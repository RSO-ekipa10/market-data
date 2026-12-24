import { call } from "./harness.js";
import type { CallOptions, Harness } from "./harness.js";

export const GRAPHQL = "/v1/market-data/graphql";

export interface GraphqlAnswer {
  status: number;
  data: Record<string, any> | null | undefined;
  errors: { message: string; path?: (string | number)[]; extensions: Record<string, unknown> }[];
}

export async function graphql(h: Harness, query: string, variables?: object, options: CallOptions = {}): Promise<GraphqlAnswer> {
  const answer = await call(h, "POST", GRAPHQL, { ...options, body: { query, ...(variables && { variables }) } });
  return { status: answer.status, data: answer.body?.["data"], errors: answer.body?.["errors"] ?? [] };
}

export const codes = ({ errors }: GraphqlAnswer): unknown[] => errors.map((error) => error.extensions["code"]);
