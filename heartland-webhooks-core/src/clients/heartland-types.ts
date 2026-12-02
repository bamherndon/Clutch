import { HeartlandItemCustomFields } from '../model/item';
import { QueryParams } from './http';

export interface PaginatedResponse<T> {
  total: number;
  pages: number;
  results: T[];
}

/**
 * Ticket from `GET /api/sales/tickets/{ticket_id}` ("Retrieve a ticket").
 *
 * This is the authoritative record behind a `sales_transaction_completed`
 * trigger ([ADR-0006](../../../design/adr/0006-webhook-is-a-trigger-api-is-truth.md)),
 * and the shape that reaches a handler — not the webhook body.
 *
 * **Lines are not included.** Heartland exposes them as a separate resource
 * ({@link TicketLinesResponse}), so a caller that needs them pays for a second
 * call. Only the fields we read are modelled; the index signature covers the
 * rest, and the names stay `snake_case` because a ticket object can be sent
 * back on an update (`design/04-conventions.md`).
 */
export interface Ticket {
  id: number;
  /** Ticket, Return, … — the same vocabulary the webhook envelope used. */
  type?: string;
  status?: string;
  public_id?: string;
  external_id?: string | null;
  total?: number;
  original_subtotal?: number;
  total_discounts?: number;
  total_item_qty?: number;
  customer_id?: number | null;
  source_location_id?: number | null;
  station_id?: number | null;
  completed_at?: string | null;
  [key: string]: unknown;
}

/**
 * Ticket line from `GET /api/sales/tickets/{ticket_id}/lines`.
 */
export interface TicketLine {
  id: number;
  /** ItemLine, TaxLine, etc. */
  type: string;
  item_id?: number;
  item_description?: string;
  description?: string;
  [key: string]: unknown;
}
export type TicketLinesResponse = PaginatedResponse<TicketLine>;

/**
 * Inventory value row from `GET /api/inventory/values`.
 */
export interface InventoryValueRow {
  item_id: number;
  location_id?: number;
  qty?: number;
  qty_on_hand?: number;
  qty_committed?: number;
  qty_on_po?: number;
  qty_in_transit?: number;
  qty_available?: number;
  unit_cost?: number;
  [key: string]: unknown;
}
export type InventoryValuesResponse = PaginatedResponse<InventoryValueRow>;

export interface InventoryItem {
  id: number;
  description?: string;
  long_description?: string;
  cost?: number | null;
  price?: number | null;
  public_id?: string;
  default_lookup_id?: number | null;
  custom?: HeartlandItemCustomFields | null;
  [key: string]: unknown;
}

export type PurchaseOrderStatus = 'pending' | 'open' | 'closed' | 'canceled';

export interface PurchaseOrder {
  id: number;
  status?: string;
  receive_at_location_id?: number | null;
  created_at?: string;
  updated_at?: string;
  created_by_user_id?: number | null;
  updated_by_user_id?: number | null;
  [key: string]: unknown;
}
export type PurchaseOrdersResponse = PaginatedResponse<PurchaseOrder>;

export interface PurchaseOrderLine {
  id: number;
  purchase_order_id?: number;
  item_id?: number;
  qty?: number;
  unit_cost?: number | null;
  [key: string]: unknown;
}
export type PurchaseOrderLinesResponse = PaginatedResponse<PurchaseOrderLine>;

export interface Receipt {
  id: number;
  purchase_order_id?: number | null;
  location_id?: number | null;
  [key: string]: unknown;
}

export interface ReceiptLine {
  item_id: number;
  qty: number;
  receipt_id?: number;
  unit_cost?: number | null;
}

export type HeartlandReportQuery = QueryParams;
