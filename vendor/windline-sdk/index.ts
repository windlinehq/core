// Temporary stand-in. Replace it with the npm package once @windline/sdk is published.
export type Cardinality = "single" | "multiple";

export interface ScopeMetadata {
  name: string;
  version: number;
  cardinality: Cardinality;
}
