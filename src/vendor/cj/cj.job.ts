import { logger } from '../../common/logger';
import type { Container } from '../../container';

const log = logger('cj-sync');

/** One scheduled round: open orders first, then the products due. A no-op until CJ is connected. */
export async function cjRound(c: Pick<Container, 'cj' | 'cjOrders'>, budgetMs = 50_000) {
  const orders = await c.cjOrders.pollOpen(budgetMs * 0.3);
  const products = await c.cj.scheduledSync(budgetMs * 0.6);
  if (products && (products.synced || products.failed)) {
    log.info(`Synced ${products.synced} CJ product(s), ${products.failed} failed, ${products.remaining} still due`);
  }
  return { orders, products };
}

/** Long-lived hosts; Vercel runs the same round from a cron (api/index.ts). */
export function startCjJob(c: Pick<Container, 'cj' | 'cjOrders'>, intervalMs = 5 * 60_000): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async () => {
    try {
      await cjRound(c);
    } catch (e) {
      log.error('CJ sync round failed', e);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
