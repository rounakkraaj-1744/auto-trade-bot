declare module "bun:sqlite" {
  export class Database {
    constructor(filename: string);
    exec(sql: string): this;
    prepare<T = unknown>(sql: string): {
      all(...params: unknown[]): T[];
      get(...params: unknown[]): T | null;
      run(...params: unknown[]): unknown;
    };
    transaction<T>(callback: () => T): () => T;
  }
}
