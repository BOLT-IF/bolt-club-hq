import type { PrepaidPort, PublishOgPort } from "../core/ports";

/**
 * Recording fakes: every call is kept so tests can assert on what was requested.
 * Methods return resolved promises directly (no async body) so they satisfy the port
 * signatures without an `await` that has nothing to wait for.
 */

export class FakePrepaid implements PrepaidPort {
  readonly calls: Array<Parameters<PrepaidPort["isPrepaid"]>[0]> = [];
  private readonly prepaid = new Set<string>();

  markPrepaid(memberId: string, eventId: string): void {
    this.prepaid.add(`${memberId}:${eventId}`);
  }

  isPrepaid(input: Parameters<PrepaidPort["isPrepaid"]>[0]): Promise<boolean> {
    this.calls.push(input);
    return Promise.resolve(this.prepaid.has(`${input.memberId}:${input.eventId}`));
  }
}

/** KV-shaped fake: a plain map from key to published HTML. */
export class FakePublishOg implements PublishOgPort {
  readonly calls: Array<Parameters<PublishOgPort["publishOg"]>[0]> = [];
  readonly store = new Map<string, string>();
  publishOg(input: Parameters<PublishOgPort["publishOg"]>[0]): Promise<void> {
    this.calls.push(input);
    this.store.set(input.key, input.html);
    return Promise.resolve();
  }
}
