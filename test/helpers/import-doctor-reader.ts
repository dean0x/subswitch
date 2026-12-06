import { tsImport } from "tsx/esm/api";

/** An unrelated worker can import the reader without a file operation or a reply. */
await tsImport("../../src/doctor-file-read.ts", import.meta.url);
