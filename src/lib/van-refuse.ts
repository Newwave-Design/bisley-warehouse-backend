/**
 * A customer has refused their van delivery. The drop comes off the van straight away, in the warehouse and so on the
 * desk too (the desk reads the warehouse plan), even from a confirmed van as long as it has not left. Mark is emailed
 * at once so MP and the load can be put right. No order value goes in the email.
 */
import { createNotification } from './notifications.js';
import { longDay, sendVanEmail } from './van-post.js';
import { VanRouteError, deliveryDay, recordContact, removeStop, stopWithRoute, type RouteView, type StopView } from './van-routes.js';

/** Who is told when a customer refuses: VAN_REFUSED_TO (commas between addresses) when set, or Mark. */
export function refusedTo(): string[] {
  const set = String(process.env.VAN_REFUSED_TO || 'mark@ovara.co.uk');
  return [...new Set(set.split(',').map((address) => address.trim()).filter((address) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)))];
}

/** The email to Mark. Names, address and items, so the drop can be found; never what the order is worth. */
export function refusedEmail(route: Pick<RouteView, 'name' | 'date' | 'status' | 'runSheetAt'>, stop: Pick<StopView, 'pickListNumber' | 'customerName' | 'phone' | 'addressLines' | 'postcode' | 'items' | 'mpDelivery'>, note: string, by: string): { subject: string; text: string } {
  const order = stop.pickListNumber || 'Loose load';
  const delivery = route.date ? deliveryDay(stop, route.date) : '';
  return {
    subject: `Customer refused van delivery: ${order} off ${route.name}`,
    text: [
      `${stop.customerName || 'The customer'} has refused their van delivery, so ${order} has been taken off ${route.name}.`,
      'It is already off the van in the warehouse and on the desk.',
      '',
      `Van: ${route.name}`,
      `Collection: ${route.date ? longDay(route.date) : 'not set'}`,
      `Delivery: ${delivery ? longDay(delivery) : 'not set'}`,
      `Order: ${order}`,
      `Customer: ${stop.customerName || '-'}${stop.phone ? `, ${stop.phone}` : ''}`,
      `Address: ${[...stop.addressLines, stop.postcode].filter(Boolean).join(', ') || '-'}`,
      `Items: ${stop.items.map((item) => `${item.qty} x ${item.title}`).join(', ') || '-'}`,
      note ? `What they said: ${note}` : '',
      `Recorded by: ${by}`,
      '',
      route.runSheetAt ? 'MP already has the run sheet for this van. Send it again so they have the drop off it.' : '',
      route.status === 'LOCKED' ? 'The van was confirmed. Its labels and load may need changing.' : '',
    ].filter((line, index, all) => line || all[index - 1]).join('\n').trim(),
  };
}

export async function refuseStop(stopId: string, input: { note?: unknown }, actor: string): Promise<{ removed: string; emailed: string[]; emailError: string | null }> {
  const { stop, route } = await stopWithRoute(stopId);
  if (route.status !== 'PLANNED' && route.status !== 'LOCKED') throw new VanRouteError(409, `${route.name} has already left. Mark the drop not delivered instead.`);
  const note = String(input.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  // On the drop's record before it goes, for the history. A run with no date has no day to refuse, so there is nothing to record.
  if (route.date) await recordContact(stopId, { method: 'call', outcome: 'cannot_do', note: `Refused the delivery${note ? `: ${note}` : ''}` }, actor);
  const order = stop.pickListNumber || 'Loose load';
  await removeStop(stopId, actor, {
    evenIfConfirmed: true,
    summary: 'Customer refused: took a stop off',
    orderNote: `Customer refused the van delivery${route.date ? ` on ${longDay(deliveryDay(stop, route.date))}` : ''}; taken off ${route.name}${note ? `. ${note}` : ''}`,
  });
  await createNotification('van_delivery', `Customer refused: ${order} off ${route.name}`, `${stop.customerName || 'The customer'} refused the van delivery.${note ? ` ${note}` : ''}`, { link: '/van-routes', severity: 'warning' });
  const email = refusedEmail(route, stop, note, actor);
  const emailed: string[] = [];
  let emailError: string | null = null;
  for (const to of refusedTo()) {
    try {
      emailed.push(await sendVanEmail(to, email.subject, email.text));
    } catch (error) {
      emailError = error instanceof Error ? error.message : 'The email could not be sent.';
      console.warn('Refused van delivery email not sent', emailError);
    }
  }
  return { removed: order, emailed, emailError };
}
