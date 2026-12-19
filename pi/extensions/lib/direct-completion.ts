import {
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Context as ModelContext,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** A test-only stand-in for the provider call; production goes through ModelRegistry.complete(). */
export type DirectCompleteFunction = (
	model: Model<Api>,
	context: ModelContext,
	options?: SimpleStreamOptions,
) => Promise<AssistantMessage>;

type ModelRegistry = ExtensionContext["modelRegistry"];

function cancellationError(signal: AbortSignal): unknown {
	return signal.reason ?? Object.assign(new Error("Cancelled"), { name: "AbortError" });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw cancellationError(signal);
}

export function withCancellation<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(cancellationError(signal));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(cancellationError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * Authenticated one-shot completion with custom-provider support.
 *
 * Production requests dispatch through ModelRegistry.complete() so Pi's model
 * runtime preserves custom providers, resolved authentication, and provider
 * routing. A caller-supplied override retains the legacy injectable path used
 * by focused extension tests; registered provider streams still take precedence
 * over that override.
 *
 * Does not add tools or mutate the model context or session.
 */
export async function completeDirectRequest(
	modelRegistry: ModelRegistry,
	model: Model<Api>,
	context: ModelContext,
	requestOptions: SimpleStreamOptions,
	override?: DirectCompleteFunction,
): Promise<AssistantMessage> {
	throwIfAborted(requestOptions.signal);
	if (!override) {
		return withCancellation(
			modelRegistry.complete(model, context, requestOptions),
			requestOptions.signal,
		);
	}

	const auth = await withCancellation(
		modelRegistry.getApiKeyAndHeaders(model),
		requestOptions.signal,
	);
	if (!auth.ok) throw new Error(auth.error);
	throwIfAborted(requestOptions.signal);

	const providerAuth = await withCancellation(
		modelRegistry.getProviderAuth(model.provider),
		requestOptions.signal,
	);
	const requestModel = providerAuth?.auth.baseUrl
		? { ...model, baseUrl: providerAuth.auth.baseUrl }
		: model;
	const options: SimpleStreamOptions = {
		...requestOptions,
		apiKey: auth.apiKey,
		headers: auth.headers,
		env: auth.env,
	};

	const customStream = modelRegistry.getRegisteredProviderConfig(model.provider)?.streamSimple;
	if (customStream) {
		return withCancellation(
			// Pi normalizes the context before any provider stream; do the same here.
			customStream(requestModel, normalizeContext(context), options).result(),
			requestOptions.signal,
		);
	}
	return withCancellation(override(requestModel, context, options), requestOptions.signal);
}
