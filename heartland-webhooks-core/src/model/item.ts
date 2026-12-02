/**
 * The BAM-mandated custom item fields, in the API's own spelling.
 *
 * **One definition, shared by every module** ([ADR-0005](../../../design/adr/0005-assume-bam-item-schema.md),
 * [invariant 9](../../../design/03-invariants.md)): add a field here rather than
 * reaching into `custom` with a string literal downstream.
 *
 * `snake_case`, because this describes what `InventoryItem.custom` actually
 * contains. It used to be camelCase, which was correct while the webhook
 * payload parser mapped the names on the way in; with handlers taking the API
 * record verbatim ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md))
 * there is no mapping step left, so the camelCase spelling described a shape
 * that never existed at runtime — `custom.subDepartment` read `undefined` while
 * the value sat in `custom.sub_department`, and the index signature below made
 * that a silent `undefined` rather than a type error.
 *
 * Every field is optional on purpose, and that is not pessimism about the
 * corporate mandate: a mandated field can still be blank on an individual item.
 * Code that needs one checks and reports rather than assuming.
 */
export interface HeartlandItemCustomFields {
  upc?: string;
  tags?: string;
  theme?: string;
  series?: string;
  retired?: string;
  category?: string;
  department?: string;
  launch_date?: string;
  bam_category?: string;
  bricklink_id?: string;
  tax_category?: string;
  sub_department?: string;
  retirement_date?: string;
  /** A store's own extra custom fields stay reachable without being modelled. */
  [key: string]: unknown;
}
