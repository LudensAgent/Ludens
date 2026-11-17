/**
 * L4 authorized feedback port.
 *
 * Schema-1 IR has no event node, so this version only establishes a narrow,
 * authorized delivery seam: a consumer receives declared event types for its
 * own environment binding and does nothing else. It never starts a Skill,
 * chooses a strategy, expands a grant/budget, or calls a model.
 */

export interface SkillFeedbackEvent {
  readonly type: string;
  readonly sourceId: string;
  readonly sourceEpoch?: string;
  readonly sourceEventId?: string;
  readonly environmentBindingId?: string;
  readonly observedAt: number;
  readonly payload?: unknown;
}

export interface SkillFeedbackSubscription {
  /** Event types declared by the Skill/IR and authorized by composition. */
  readonly allowedTypes: readonly string[];
  /** Events from another environment binding are not delivered. */
  readonly environmentBindingId?: string;
}

export interface SkillFeedbackConsumer {
  subscribe(
    subscription: SkillFeedbackSubscription,
    handler: (event: SkillFeedbackEvent) => void | Promise<void>,
  ): () => void;

  /** Route one trusted environment fact; returns the delivered count. */
  deliver(event: SkillFeedbackEvent): Promise<number>;
}

export interface SkillFeedbackConsumerOptions {
  /** Observes handler failures; routing continues for other subscribers. */
  readonly onError?: (
    error: unknown,
    event: SkillFeedbackEvent,
  ) => void;
}

export function createSkillFeedbackConsumer(
  options: SkillFeedbackConsumerOptions = {},
): SkillFeedbackConsumer {
  const subscriptions = new Set<{
    readonly subscription: SkillFeedbackSubscription;
    readonly handler: (event: SkillFeedbackEvent) => void | Promise<void>;
  }>();

  return {
    subscribe(subscription, handler) {
      const store = {
        subscription: {
          allowedTypes: [...subscription.allowedTypes],
          ...(subscription.environmentBindingId === undefined
            ? {}
            : {
                environmentBindingId:
                  subscription.environmentBindingId,
              }),
        },
        handler,
      };
      subscriptions.add(store);
      return () => {
        subscriptions.delete(store);
      };
    },

    async deliver(event) {
      let delivered = 0;
      for (const entry of [...subscriptions]) {
        if (!entry.subscription.allowedTypes.includes(event.type)) {
          continue;
        }
        if (
          entry.subscription.environmentBindingId !== undefined &&
          event.environmentBindingId !==
            entry.subscription.environmentBindingId
        ) {
          continue;
        }
        try {
          await entry.handler({
            type: event.type,
            sourceId: event.sourceId,
            ...(event.sourceEpoch === undefined
              ? {}
              : { sourceEpoch: event.sourceEpoch }),
            ...(event.sourceEventId === undefined
              ? {}
              : { sourceEventId: event.sourceEventId }),
            ...(event.environmentBindingId === undefined
              ? {}
              : { environmentBindingId: event.environmentBindingId }),
            observedAt: event.observedAt,
            ...(event.payload === undefined
              ? {}
              : { payload: event.payload }),
          });
          delivered += 1;
        } catch (error) {
          try {
            options.onError?.(error, event);
          } catch {
            // An error observer must not break event routing.
          }
        }
      }
      return delivered;
    },
  };
}
