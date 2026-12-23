/**
 * Vendor types an admin can connect. A built-in provider has code behind it
 * (Gooten: catalog import and order hand-off); CUSTOM stores any vendor's
 * credentials and can test the connection, ready for an adapter to be written.
 *
 * To add a vendor adapter: add its entry here, then read its credentials with
 * IntegrationService.resolve('<ID>') from the vendor's service.
 */

export interface SecretSpec {
  /** UPPER_SNAKE name the adapter reads. */
  name: string;
  label: string;
  required?: boolean;
  help?: string;
}

export interface SettingSpec {
  key: string;
  label: string;
  type: 'boolean' | 'text' | 'select';
  options?: Array<{ value: string; label: string }>;
  default?: boolean | string;
  help?: string;
}

export interface ProviderSpec {
  id: string;
  label: string;
  description: string;
  /** At most one integration of this provider (its adapter reads "the" one). */
  single: boolean;
  defaultBaseUrl?: string;
  baseUrlRequired: boolean;
  secrets: SecretSpec[];
  /** Admins may add secrets under any name. */
  freeformSecrets: boolean;
  settings: SettingSpec[];
  /** What the integration's tab offers, shown when choosing a provider. */
  features: string[];
  /** Has a catalog adapter: its products are imported into ours (VendorProductLink.vendor = id). */
  catalog?: boolean;
}

export const PROVIDERS: Record<string, ProviderSpec> = {
  GOOTEN: {
    id: 'GOOTEN',
    label: 'Gooten',
    description: 'Print-on-demand: import products into the catalog and send orders for Gooten to print and ship.',
    single: true,
    catalog: true,
    defaultBaseUrl: 'https://api.print.io/api/v/5/source/api',
    baseUrlRequired: true,
    secrets: [
      { name: 'RECIPE_ID', label: 'Recipe ID', required: true, help: 'Reads the Gooten catalog.' },
      { name: 'PARTNER_BILLING_KEY', label: 'Partner billing key', help: 'Needed to send orders; Gooten bills this account.' },
    ],
    freeformSecrets: false,
    settings: [
      {
        key: 'testMode',
        label: 'Test mode',
        type: 'boolean',
        default: true,
        help: 'Gooten checks orders but never prints, ships or bills them.',
      },
    ],
    features: ['Browse and import catalog products', 'Send paid orders for fulfilment', 'Order status refresh'],
  },
  SCALABLE_PRESS: {
    id: 'SCALABLE_PRESS',
    label: 'Scalable Press',
    description: 'Print-on-demand: browse categories & products, import into the catalog, and quote/send orders.',
    single: true,
    catalog: true,
    defaultBaseUrl: 'https://api.scalablepress.com',
    baseUrlRequired: true,
    secrets: [
      { name: 'TEST_API_KEY', label: 'Test API key', required: true, help: 'Used when Test mode is on (test_...) and for connection tests.' },
      { name: 'LIVE_API_KEY', label: 'Live API key', help: 'Used when Test mode is off (live_...); bills your Scalable Press account.' },
    ],
    freeformSecrets: false,
    settings: [
      {
        key: 'testMode',
        label: 'Test mode',
        type: 'boolean',
        default: true,
        help: 'Uses the Test API key; orders are simulated and never printed, shipped or billed.',
      },
    ],
    features: ['Browse categories and import catalog products', 'Quote & send paid orders for fulfilment', 'Order status refresh'],
  },
  CJ_DROPSHIPPING: {
    id: 'CJ_DROPSHIPPING',
    label: 'CJdropshipping',
    description: 'Stocked dropshipping: import products held in US warehouses, keep stock and cost in sync, and send orders.',
    single: true,
    catalog: true,
    defaultBaseUrl: 'https://developers.cjdropshipping.com/api2.0/v1',
    baseUrlRequired: true,
    secrets: [
      {
        name: 'API_KEY',
        label: 'API key',
        required: true,
        help: 'From CJ › My CJ › API. Access tokens are fetched and renewed automatically.',
      },
    ],
    freeformSecrets: false,
    settings: [
      {
        key: 'testMode',
        label: 'Sandbox orders',
        type: 'boolean',
        default: true,
        help: 'Orders are created as CJ sandbox orders: no charge, no shipment. Catalog, stock and prices are always real.',
      },
      {
        key: 'walletPayments',
        label: 'Allow paying CJ from the wallet',
        type: 'boolean',
        default: false,
        help: 'Off: live orders are created unpaid and someone pays them on cjdropshipping.com. On: admins can pay here with the CJ balance.',
      },
      {
        key: 'stockSource',
        label: 'US stock to sell',
        type: 'select',
        default: 'cj',
        options: [
          { value: 'cj', label: 'Only units in CJ’s own US warehouses' },
          { value: 'total', label: 'CJ plus supplier-held US units' },
        ],
      },
      {
        key: 'autoReprice',
        label: 'Reprice when CJ’s cost changes',
        type: 'boolean',
        default: true,
        help: 'Keeps the import markup. Prices edited by staff are never changed.',
      },
      {
        key: 'syncHours',
        label: 'Automatic stock and price sync',
        type: 'select',
        default: '12',
        options: [
          { value: 'off', label: 'Off' },
          { value: '6', label: 'Every 6 hours' },
          { value: '12', label: 'Every 12 hours' },
          { value: '24', label: 'Every 24 hours' },
        ],
        help: 'Each product costs 20 of the daily CJ API points (50,000 on a new account).',
      },
      {
        key: 'qps',
        label: 'CJ requests per second',
        type: 'select',
        default: '1',
        options: [
          { value: '1', label: '1 (Free, level 0–1)' },
          { value: '2', label: '2 (Plus, level 2)' },
          { value: '4', label: '4 (Prime, level 3)' },
          { value: '6', label: '6 (Advanced, level 4–5)' },
        ],
      },
      { key: 'quoteZip', label: 'ZIP for shipping estimates', type: 'text', default: '10001', help: 'US ZIP code used when importing.' },
    ],
    features: ['Import products with US stock', 'Stock and price sync', 'Shipping quotes, orders and tracking'],
  },
  CUSTOM: {
    id: 'CUSTOM',
    label: 'Custom API',
    description: 'Any other vendor: store its credentials and test the connection. Product and order features need an adapter.',
    single: false,
    baseUrlRequired: false,
    secrets: [],
    freeformSecrets: true,
    settings: [
      {
        key: 'authType',
        label: 'How the API key is sent',
        type: 'select',
        default: 'none',
        options: [
          { value: 'none', label: 'Not sent' },
          { value: 'bearer', label: 'Authorization: Bearer <secret>' },
          { value: 'header', label: 'Custom header' },
          { value: 'query', label: 'Query parameter' },
          { value: 'basic', label: 'Basic auth (two secrets: USERNAME, PASSWORD)' },
        ],
      },
      { key: 'authSecret', label: 'Secret to send', type: 'text', help: 'The secret name, e.g. API_KEY.' },
      { key: 'authName', label: 'Header or parameter name', type: 'text', help: 'e.g. X-Api-Key or api_key.' },
      { key: 'testPath', label: 'Connection test path', type: 'text', help: 'GET request relative to the base URL, e.g. /v1/products.' },
    ],
    features: ['Credentials stored encrypted', 'Connection test'],
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS);
