import { GraphQLError, Kind, visit } from "graphql";
import type { ASTVisitor, DocumentNode, FieldNode, FragmentDefinitionNode, OperationDefinitionNode, SelectionSetNode, ValidationContext, ValidationRule, ValueNode } from "graphql";
import type { GraphqlSettings } from "../../usecases/ports/runtime.js";

// What a query may cost (ADR-023). A query over a limit is refused before any of it runs.

/**
 * graphql compares every pair of fields that share a name while it validates, so its work grows with the square of
 * what a document selects. The largest sensible query selects well under half of this.
 */
const MAX_SELECTIONS = 200;

/** What a field that reads the database costs on top of the one of every field. */
const READ_COST = 20;

/** Fields that read the database, each alias counted: a query's reads run side by side, on the pool all requests share. */
const MAX_READS = 20;

/** The fields answered in pages: the list their `first` sizes, and the sizes the use cases give it. */
const PAGED: Readonly<Record<string, { list: string; fallback: number; max: number }>> = {
  "Query.markets": { list: "items", fallback: 20, max: 100 },
  "Query.history": { list: "buckets", fallback: 100, max: 500 },
  "Market.history": { list: "buckets", fallback: 100, max: 500 },
};

/** The types behind the fields whose selections are priced by type. */
const FIELD_TYPES: Readonly<Record<string, string>> = {
  "Query.markets": "MarketPage",
  "Query.market": "Market",
  "Query.history": "PriceHistory",
  "MarketPage.items": "Market",
  "Market.history": "PriceHistory",
};

const limitError = (message: string, code: string, node?: OperationDefinitionNode | FieldNode): GraphQLError =>
  new GraphQLError(message, { ...(node && { nodes: [node] }), extensions: { code, status: 400 } });

/** Checked on the parsed document, ahead of graphql's own rules, whose work it bounds. */
export function selectionLimitError(document: DocumentNode): GraphQLError | null {
  let selections = 0;
  const count = (): void => void selections++;
  visit(document, { Field: count, FragmentSpread: count, InlineFragment: count });
  if (selections <= MAX_SELECTIONS) return null;
  return limitError(`The query selects ${selections} fields and fragments; the limit is ${MAX_SELECTIONS}`, "complexity_limit_exceeded");
}

interface Size {
  /** Levels of nested fields. */
  depth: number;
  cost: number;
  /** Reads of the database; the history of every market in a page is one. */
  reads: number;
}

/** The list that the enclosing field pages, and how many rows of it were asked for. */
interface Page {
  list: string;
  rows: number;
}

type Variables = Record<string, unknown>;

function valueOf(node: ValueNode, variables: Variables): unknown {
  // An own property only: a variable may be called "toString".
  if (node.kind === Kind.VARIABLE) return Object.hasOwn(variables, node.name.value) ? variables[node.name.value] : undefined;
  if (node.kind === Kind.INT) return Number(node.value);
  if (node.kind === Kind.LIST) return node.values;
  return node.kind === Kind.NULL ? null : node;
}

/** The rows a paged field asks for: the number of `ids`, else `first`. What the use case would refuse is bounded too. */
function rowsOf(field: FieldNode, { fallback, max }: { fallback: number; max: number }, variables: Variables): number {
  const argument = (name: string): unknown => {
    const found = field.arguments?.find((candidate) => candidate.name.value === name);
    return found === undefined ? undefined : valueOf(found.value, variables);
  };
  const ids = argument("ids");
  // A single id is read as a list of one.
  const named = ids === undefined || ids === null ? undefined : Array.isArray(ids) ? ids.length : 1;
  const wanted = named ?? argument("first");
  return typeof wanted === "number" ? Math.min(max, Math.max(1, wanted)) : fallback;
}

/**
 * The depth and the cost of an operation. Each selected field costs 1, and READ_COST more when it reads; what is under
 * a paged list costs once for every row asked for, and a page costs its rows also when it selects none of them, since
 * they are read all the same. `__schema` and `__type` cost nothing: they are refused outside a
 * local run.
 */
function measure(operation: OperationDefinitionNode, fragments: ReadonlyMap<string, FragmentDefinitionNode>, sent: Variables): Size {
  // What the request leaves out has the default that the operation declares.
  const variables: Variables = {};
  for (const { variable, defaultValue } of operation.variableDefinitions ?? []) {
    if (defaultValue) variables[variable.name.value] = valueOf(defaultValue, {});
  }
  Object.assign(variables, sent);

  // A fragment is measured once for each page it is spread into, and a cycle, which graphql reports, ends at once.
  const measured = new Map<string, Size>();

  const ofSet = (set: SelectionSetNode, type: string, page: Page | null): Size => {
    const total: Size = { depth: 0, cost: 0, reads: 0 };
    const add = ({ depth, cost, reads }: Size): void => {
      total.depth = Math.max(total.depth, depth);
      total.cost += cost;
      total.reads += reads;
    };
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) add(ofField(selection, type, page));
      else if (selection.kind === Kind.INLINE_FRAGMENT) add(ofSet(selection.selectionSet, type, page));
      else add(ofFragment(selection.name.value, page));
    }
    return total;
  };

  const ofField = (field: FieldNode, type: string, page: Page | null): Size => {
    const name = field.name.value;
    if (name === "__schema" || name === "__type") return { depth: 1, cost: 0, reads: 0 };
    const key = `${type}.${name}`;
    const paged = PAGED[key];
    const inner = paged ? { list: paged.list, rows: rowsOf(field, paged, variables) } : null;
    const below = field.selectionSet ? ofSet(field.selectionSet, FIELD_TYPES[key] ?? "", inner ?? page) : { depth: 0, cost: 0, reads: 0 };
    // The history of a market is a read of its own, also when it is read along with others.
    const reads = (type === "Query" && name !== "__typename") || key === "Market.history";
    const own = reads ? 1 + READ_COST : 1;
    const times = page?.list === name ? page.rows : 1;
    return { depth: below.depth + 1, cost: (own + Math.max(below.cost, inner?.rows ?? 0)) * times, reads: below.reads + (reads ? 1 : 0) };
  };

  const ofFragment = (name: string, page: Page | null): Size => {
    const key = `${name} ${page?.list ?? ""} ${page?.rows ?? ""}`;
    const known = measured.get(key);
    if (known !== undefined) return known;
    const fragment = fragments.get(name);
    if (fragment === undefined) return { depth: 0, cost: 0, reads: 0 };
    measured.set(key, { depth: 0, cost: 0, reads: 0 });
    const size = ofSet(fragment.selectionSet, fragment.typeCondition.name.value, page);
    measured.set(key, size);
    return size;
  };

  return ofSet(operation.selectionSet, "Query", null);
}

const limits =
  ({ maxDepth, maxComplexity }: GraphqlSettings, variables: Variables) =>
  (context: ValidationContext): ASTVisitor => ({
    Document({ definitions }) {
      const fragments = new Map(definitions.flatMap((node) => (node.kind === Kind.FRAGMENT_DEFINITION ? [[node.name.value, node]] : [])));
      for (const operation of definitions) {
        if (operation.kind !== Kind.OPERATION_DEFINITION) continue;
        const { depth, cost, reads } = measure(operation, fragments, variables);
        if (depth > maxDepth) {
          context.reportError(limitError(`The query is ${depth} levels deep; the limit is ${maxDepth}`, "depth_limit_exceeded", operation));
        }
        if (cost > maxComplexity) {
          context.reportError(limitError(`The query costs ${cost}; the limit is ${maxComplexity}`, "complexity_limit_exceeded", operation));
        }
        if (reads > MAX_READS) {
          context.reportError(limitError(`The query reads ${reads} times; the limit is ${MAX_READS}`, "complexity_limit_exceeded", operation));
        }
      }
    },
  });

const noIntrospection = (context: ValidationContext): ASTVisitor => ({
  Field(node) {
    if (node.name.value !== "__schema" && node.name.value !== "__type") return;
    context.reportError(limitError("Introspection is disabled; the schema is part of the API contract", "introspection_disabled", node));
  },
});

/** The validation rules of one request; its variables decide page sizes. */
export function limitRules(settings: GraphqlSettings, variables: Variables = {}): ValidationRule[] {
  return [limits(settings, variables), ...(settings.introspection ? [] : [noIntrospection])];
}
