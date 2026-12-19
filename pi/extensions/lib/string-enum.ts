import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

/** Preserve Pi's string enum schema and its literal union inside TypeBox objects. */
export function stringEnum<const T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
) {
	return Type.Unsafe<T[number]>(StringEnum(values, options));
}
