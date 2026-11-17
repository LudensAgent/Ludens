/**
 * Minimal domain operation declarations.
 *
 * A declaration says that a provider claims support for one operation contract
 * and names its input/output schema anchors. It is not an executable URL, a
 * schema loader, a permission grant, a health signal, or a task plan. Schema
 * resolution and invocation belong to the owning domain and trusted
 * composition, not to this shared type.
 */

export interface OperationSchemaRef {
  readonly schemaId: string;

  /** Opaque schema revision; never sorted or interpreted as a timestamp. */
  readonly revision: string;
}

export const OPERATION_SCHEMA_REF_KEYS = [
  "schemaId",
  "revision",
] as const satisfies readonly (keyof OperationSchemaRef)[];

const _schemaRefKeysComplete: Exclude<
  keyof OperationSchemaRef,
  (typeof OPERATION_SCHEMA_REF_KEYS)[number]
> extends never
  ? true
  : never = true;
void _schemaRefKeysComplete;

export interface DomainOperationDeclaration {
  readonly operationId: string;

  /** Operation contract version, not the npm, game, or asset version. */
  readonly contractVersion: string;
  readonly inputSchema: OperationSchemaRef;
  readonly outputSchema: OperationSchemaRef;
}

export const DOMAIN_OPERATION_DECLARATION_KEYS = [
  "operationId",
  "contractVersion",
  "inputSchema",
  "outputSchema",
] as const satisfies readonly (keyof DomainOperationDeclaration)[];

const _operationDeclarationKeysComplete: Exclude<
  keyof DomainOperationDeclaration,
  (typeof DOMAIN_OPERATION_DECLARATION_KEYS)[number]
> extends never
  ? true
  : never = true;
void _operationDeclarationKeysComplete;
