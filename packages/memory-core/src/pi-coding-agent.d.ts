/**
 * What the code from pi-memory-evolution reads of Pi's `ExtensionContext`: the model to ask, and the models there are.
 * Declared here so that code stays as it is there, without installing Pi's terminal program for one type. pi-ai's
 * `Models` has this `complete`.
 */
declare module "@earendil-works/pi-coding-agent" {
	import type { Api, Model, Models } from "@earendil-works/pi-ai";

	export interface ExtensionContext {
		model: Model<Api> | undefined;
		modelRegistry: Pick<Models, "complete"> & { getAvailable(): Model<Api>[] };
	}
}
