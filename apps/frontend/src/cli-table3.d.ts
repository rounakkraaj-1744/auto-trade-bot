declare module "cli-table3" {
  export default class Table {
    constructor(options?: {
      head?: string[];
      style?: { head?: string[]; border?: string[]; compact?: boolean };
      wordWrap?: boolean;
      colWidths?: number[];
    });
    push(row: string[]): void;
    toString(): string;
  }
}
