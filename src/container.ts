import type { PrismaClient } from '@prisma/client';
import { BuyAgainService } from './account/buy-again.service';
import { GiftCardService } from './account/gift-cards.service';
import { NotificationPrefsService } from './account/notification-prefs.service';
import { PaymentMethodService } from './account/payment-methods.service';
import { PrivacyService } from './account/privacy.service';
import { SessionService } from './account/sessions.service';
import { StoreCreditService } from './account/store-credit.service';
import { TwoFactorService } from './account/two-factor.service';
import { CustomerReturnService } from './account/returns.service';
import { ReviewService } from './account/reviews.service';
import { SavedItemService } from './account/saved-items.service';
import { AccountSummaryService } from './account/summary.service';
import { CatalogAdminService } from './admin/catalog.service';
import { AdminCustomerService } from './admin/customers.service';
import { AdminInboxService } from './admin/inbox.service';
import { AdminPromotionService } from './admin/promotions.service';
import { AdminOrderService } from './admin/orders.service';
import { AdminReportService } from './admin/reports.service';
import { AdminReturnService } from './admin/returns.service';
import { AnalyticsService } from './analytics/analytics.service';
import { AuthService } from './auth/auth.service';
import { JwtService } from './auth/jwt';
import { CartService } from './cart/cart.service';
import { PromotionService } from './promo/promotion.service';
import { StorefrontService } from './product/storefront.service';
import { Mailer } from './notify/mailer';
import type { Config } from './config';
import { OrderExpiryService } from './order/expiry';
import { OrderService } from './order/order.service';
import type { PaymentGateway } from './payment/gateway';
import { ManualPaymentGateway } from './payment/manual-gateway';
import { StripePaymentGateway } from './payment/stripe-gateway';
import { WebhookEventStore } from './payment/webhook/event-store';
import { StripeWebhookService } from './payment/webhook/webhook.service';
import { CategoryService } from './product/category.service';
import { CatalogFileReader } from './product/importer/file-reader';
import { CatalogImportService } from './product/importer/import.service';
import { CatalogBulkUpdateService } from './product/importer/bulk-update.service';
import { CatalogExportService } from './product/importer/export.service';
import { ImageCheckService } from './product/image-check';
import { ImageUploadService } from './product/image-upload.service';
import { createObjectStorage, type ObjectStorage } from './storage/object-storage';
import { pricingRules } from './order/pricing';
import { ProductService } from './product/product.service';
import { SellerSubmissionService } from './seller/submission.service';
import { ReviewQueueService } from './seller/review-queue.service';
import { AuditService } from './audit/audit.service';
import { ManualShippingProvider } from './shipping/manual-provider';
import type { ShippingProvider } from './shipping/shipping-provider';
import { SupportService } from './support/support.service';
import { AccountService } from './user/account.service';
import { AddressService } from './user/address.service';
import { IntegrationService } from './integrations/integration.service';
import { SecretBox } from './integrations/secret-box';
import { GootenService } from './vendor/gooten/gooten.service';
import { ScalablePressService } from './vendor/scalablepress/scalablepress.service';
import { CjOrderService } from './vendor/cj/cj.orders';
import { CjService } from './vendor/cj/cj.service';
import { CjWebhookService } from './vendor/cj/cj.webhook';
import { PersonalizeService } from './personalize/personalize.service';
import { SupplierOnboardingService } from './supplier/onboarding.service';
import { SellerOrderService } from './seller/seller-orders.service';
import { SellerTicketService } from './seller/tickets.service';
import { createCrm, type CrmModule } from './crm/crm.module';

/** Every service, wired once. Tests build one with a scripted gateway. */
export interface Container {
  config: Config;
  prisma: PrismaClient;
  jwt: JwtService;
  gateway: PaymentGateway;
  auth: AuthService;
  addresses: AddressService;
  /** The signed-in user's profile and password. */
  accounts: AccountService;
  /** Help-center messages and seller applications. */
  support: SupportService;
  /** Storefront funnel events (FR-IN-05). */
  analytics: AnalyticsService;
  categories: CategoryService;
  products: ProductService;
  /** Promo codes (contract B1). */
  promotions: PromotionService;
  /** Server-side PLP search, facets, related items, recommendations, suggestions (contract A). */
  storefront: StorefrontService;
  catalogImport: CatalogImportService;
  /** Bulk price/stock/status updates (FR-IM-10). */
  catalogUpdates: CatalogBulkUpdateService;
  /** Catalog export in the template's columns (NFR-06). */
  catalogExport: CatalogExportService;
  /** Product image files: upload, copy from a link, and metadata for stored URLs. */
  imageUploads: ImageUploadService;
  /** Image URL checks (FR-IM-08). */
  imageChecks: ImageCheckService;
  /** Admin catalog: products, variants, inventory, images (FR-AD-01/03/05). */
  catalogAdmin: CatalogAdminService;
  /** Seller portal: submissions, review decisions and seller stock. */
  submissions: SellerSubmissionService;
  /** Review queue tabs, automatic checks, structured decisions and bulk approval. */
  reviewQueue: ReviewQueueService;
  /** Catalog audit log: append-only; `record` never throws. */
  audit: AuditService;
  cart: CartService;
  orders: OrderService;
  /** Account home tiles (contract C1). */
  accountSummary: AccountSummaryService;
  /** Saved items / hearts (C5). */
  savedItems: SavedItemService;
  /** The customer's returns list (C3). */
  customerReturns: CustomerReturnService;
  /** Buy again (C4). */
  buyAgain: BuyAgainService;
  /** Product reviews: customer, public and moderation (C6). */
  reviews: ReviewService;
  /** Admin operations: orders, fulfilment, shipping, cancellation (FR-AD-02/04, FR-IN-03/04). */
  adminOrders: AdminOrderService;
  /** Returns and refunds (FR-AD-07). */
  adminReturns: AdminReturnService;
  /** Customer records and staff roles (FR-AD-06/08). */
  adminCustomers: AdminCustomerService;
  /** Support messages and seller applications inbox (contract D1). */
  adminInbox: AdminInboxService;
  /** Promotion codes CRUD (contract D3). */
  adminPromotions: AdminPromotionService;
  /** Analytics summary, sales report, settings. */
  adminReports: AdminReportService;
  /** SHIPPING_PROVIDER (manual only for now). */
  shipping: ShippingProvider;
  expiry: OrderExpiryService;
  webhookStore: WebhookEventStore;
  /** Log-only customer messages (notifications table). Never throws. */
  mailer: Mailer;
  /** Present only when PAYMENT_PROVIDER=stripe. */
  stripeWebhook: StripeWebhookService | null;
  // ── Account settings (contract C8–C13) ──
  /** Signed-in devices (user_sessions). */
  sessions: SessionService;
  /** 2-step verification codes (log-only "SMS"). */
  twoFactor: TwoFactorService;
  notificationPrefs: NotificationPrefsService;
  storeCredit: StoreCreditService;
  giftCards: GiftCardService;
  /** Saved cards; 501 unless the gateway has a vault (Stripe). */
  paymentMethods: PaymentMethodService;
  /** Data export and account deletion. */
  privacy: PrivacyService;
  /** Vendor API connections with sealed secrets (Settings › API integrations). */
  integrations: IntegrationService;
  /** Gooten print-on-demand vendor: catalog import and order hand-off. */
  gooten: GootenService;
  /** Scalable Press print-on-demand vendor: catalog import and order hand-off. */
  scalablePress: ScalablePressService;
  /** CJdropshipping: US-stocked products, import and stock/price sync. */
  cj: CjService;
  /** Orders sent to CJ: creation, payment, status and tracking. */
  cjOrders: CjOrderService;
  cjWebhook: CjWebhookService;
  /** Print-on-demand personalization: shoppers' artwork, previews and designs. */
  personalize: PersonalizeService;
  /** Supplier onboarding: applications, screening, scorecard, documents, approval and suspension. */
  supplierOnboarding: SupplierOnboardingService;
  /** Sellers' orders: ship, cancel, returns, earnings and weekly payouts. */
  sellerOrders: SellerOrderService;
  /** Seller Help & support tickets and their staff side. */
  sellerTickets: SellerTicketService;
  /** CRM (designs/crm): customers, suppliers, tickets, tasks and dashboard for the admin team. */
  crm: CrmModule;
}

export function createContainer(
  config: Config,
  prisma: PrismaClient,
  overrides: { gateway?: PaymentGateway; storage?: ObjectStorage } = {},
): Container {
  const stripe = config.payment.provider === 'stripe';
  if (stripe) StripeWebhookService.requireRealSecret(config.payment.stripe.webhookSecret);

  const gateway =
    overrides.gateway ??
    (stripe
      ? new StripePaymentGateway(config.payment.stripe.secretKey, config.payment.stripe.timeoutMs)
      : new ManualPaymentGateway());

  const jwt = new JwtService(config.jwt.secret, config.jwt.expirationMs);
  const webhookStore = new WebhookEventStore(prisma);
  const mailer = new Mailer(prisma, config.mail);
  const analytics = new AnalyticsService(prisma);
  const orders = new OrderService(prisma, gateway, config, { mailer, analytics });
  const sessions = new SessionService(prisma, Math.max(config.jwt.expirationMs, config.jwt.rememberExpirationMs));
  const twoFactor = new TwoFactorService(prisma, mailer, config.store.name);
  const auth = new AuthService(prisma, jwt, config, mailer, sessions, twoFactor);
  const paymentMethods = new PaymentMethodService(prisma, gateway);
  const shipping: ShippingProvider = new ManualShippingProvider();
  const catalogReader = new CatalogFileReader(config.catalogImport.maxRows);
  const imageChecks = new ImageCheckService(prisma, config.imageChecks);
  const imageUploads = new ImageUploadService(prisma, overrides.storage ?? createObjectStorage(config.imageStorage), config.imageStorage);
  const catalogImport = new CatalogImportService(prisma, catalogReader, imageChecks, config.order.currency, imageUploads);
  const catalogExport = new CatalogExportService(prisma, config.order.currency);
  const promotions = new PromotionService(prisma);
  const cart = new CartService(prisma, pricingRules(config), config.order.currency, promotions);
  const savedItems = new SavedItemService(prisma, cart);
  const customerReturns = new CustomerReturnService(prisma, config);
  const catalogAdmin = new CatalogAdminService(prisma, catalogImport, imageChecks, config.inventory.lowStockThreshold, imageUploads.enabled);
  const integrations = new IntegrationService(prisma, new SecretBox(config.integrations.encryptionKey), config.integrations.timeoutMs);
  const gooten = new GootenService(prisma, integrations, catalogAdmin, config.integrations.timeoutMs, config.order.currency, imageUploads);
  const scalablePress = new ScalablePressService(prisma, integrations, catalogAdmin, config.integrations.timeoutMs, config.order.currency, imageUploads);
  const audit = new AuditService(prisma);
  const adminOrders = new AdminOrderService(prisma, gateway, orders, shipping, mailer, config);
  const cj = new CjService(prisma, integrations, catalogAdmin, config.integrations.timeoutMs, config.order.currency);
  const cjOrders = new CjOrderService(prisma, cj, adminOrders);
  const adminReturns = new AdminReturnService(prisma, gateway, mailer, config);
  const sellerTickets = new SellerTicketService(prisma, mailer, config);
  const support = new SupportService(prisma, mailer, config);
  const submissions = new SellerSubmissionService(prisma, catalogReader, catalogImport, catalogExport, imageChecks, mailer, config, audit);

  return {
    config,
    prisma,
    jwt,
    gateway,
    auth,
    addresses: new AddressService(prisma, config.address.maxPerUser),
    accounts: new AccountService(prisma, auth, sessions),
    support,
    analytics,
    categories: new CategoryService(prisma),
    products: new ProductService(prisma, imageUploads),
    promotions,
    storefront: new StorefrontService(prisma, config.inventory.lowStockThreshold),
    catalogImport,
    catalogUpdates: new CatalogBulkUpdateService(prisma, catalogReader),
    catalogExport,
    imageChecks,
    imageUploads,
    catalogAdmin,
    submissions,
    reviewQueue: new ReviewQueueService(prisma, catalogExport, submissions, audit, config.reviewChecks),
    audit,
    cart,
    orders,
    accountSummary: new AccountSummaryService(prisma, orders, customerReturns, savedItems),
    savedItems,
    customerReturns,
    buyAgain: new BuyAgainService(prisma),
    reviews: new ReviewService(prisma, config, mailer),
    adminOrders,
    adminReturns,
    sellerOrders: new SellerOrderService(prisma, adminOrders, adminReturns),
    sellerTickets,
    crm: createCrm(prisma, config, mailer, sellerTickets, support),
    adminCustomers: new AdminCustomerService(prisma),
    adminInbox: new AdminInboxService(prisma),
    adminPromotions: new AdminPromotionService(prisma),
    adminReports: new AdminReportService(prisma, gateway, config),
    shipping,
    expiry: new OrderExpiryService(prisma, gateway, config.order.pendingExpiryMinutes),
    webhookStore,
    mailer,
    stripeWebhook: stripe
      ? new StripeWebhookService(
          orders,
          webhookStore,
          config.payment.stripe.webhookSecret,
          config.payment.stripe.inflightLeaseSeconds,
        )
      : null,
    sessions,
    twoFactor,
    notificationPrefs: new NotificationPrefsService(prisma),
    storeCredit: new StoreCreditService(prisma, config),
    giftCards: new GiftCardService(prisma, mailer, config),
    paymentMethods,
    privacy: new PrivacyService(prisma, mailer, config, sessions, paymentMethods),
    integrations,
    gooten,
    scalablePress,
    cj,
    cjOrders,
    cjWebhook: new CjWebhookService(cj, cjOrders, webhookStore),
    personalize: new PersonalizeService(prisma, imageUploads, gooten),
    supplierOnboarding: new SupplierOnboardingService(prisma, mailer, auth, config, audit),
  };
}
