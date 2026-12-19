// Minimal type declaration for archiver 8.0.0 (the package ships no .d.ts).
// The server only uses streaming ZIP generation: append(readable, opts),
// pipe to the HTTP response, finalize() and abort() on transfer failure.
declare module 'archiver' {
  import { Transform, type TransformOptions } from 'node:stream';

  export interface ArchiverOptions extends TransformOptions {
    zlib?: { level?: number };
    statConcurrency?: number;
  }

  export interface AppendOptions {
    name?: string;
    date?: Date | string;
    mode?: number;
    prefix?: string;
    store?: boolean;
    comment?: string;
  }

  export class Archiver extends Transform {
    constructor(options?: ArchiverOptions);
    append(source: NodeJS.ReadableStream | Buffer | string, data?: AppendOptions | string): this;
    finalize(): Promise<void>;
    abort(): void;
    on(event: 'error', listener: (error: Error) => void): this;
    on(event: 'warning', listener: (warning: Error) => void): this;
    on(event: 'end' | 'close' | 'finish', listener: () => void): this;
  }

  export class ZipArchive extends Archiver {
    constructor(options?: ArchiverOptions);
  }
}
