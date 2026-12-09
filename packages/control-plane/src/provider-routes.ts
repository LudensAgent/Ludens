/**
 * Model provider routes (F4-T2).
 *
 * Credentials are written separately from the read model and never returned.
 * A check performs one minimal model call and reports provider usage verbatim.
 */

import type { ProfileStore } from "@ludensagent/composition/profiles";
import { API_PREFIX } from "@ludensagent/control-plane/api-types";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import { paginate } from "@ludensagent/control-plane/pagination";
import type {
  ProviderDraft,
  ProviderSecret,
  ProviderStore,
} from "@ludensagent/control-plane/providers";
import {
  objectBody,
  optionalQueryRevision,
  optionalRevision,
  pageInput,
  requiredString,
} from "@ludensagent/control-plane/route-utils";

export interface ProviderRoutesOptions {
  readonly providers: ProviderStore;
  readonly profiles: ProfileStore;
  readonly fetch?: typeof fetch;
}

export function createProviderRoutes(
  options: ProviderRoutesOptions
): readonly ControlRoute[] {
  const { providers, profiles } = options;

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/providers`,
      handler: (context) => ({
        status: 200,
        body: paginate(providers.list(), pageInput(context.url)),
      }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/providers`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const created = await providers.create(
          body["provider"] as ProviderDraft,
          body["secret"] as ProviderSecret | undefined
        );
        return { status: 201, body: created };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/providers/:providerId`,
      handler: (context) => {
        const view = providers.get(context.params["providerId"]!);
        if (view === null) {
          throw new HttpError(404, "provider_not_found", "provider not found");
        }
        return { status: 200, body: view };
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/providers/:providerId`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const revision = optionalRevision(body["revision"]);
        if (revision === undefined) {
          throw new HttpError(400, "invalid_input", "revision is required");
        }
        const updated = await providers.update(
          context.params["providerId"]!,
          revision,
          body["provider"] as ProviderDraft,
          body["secret"] as ProviderSecret | undefined
        );
        return { status: 200, body: updated };
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/providers/:providerId`,
      handler: async (context) => {
        const providerId = context.params["providerId"]!;
        const used = (await profiles.list()).some(
          (profile) => profile.models.provider.providerId === providerId
        );
        if (used) {
          throw new HttpError(
            409,
            "provider_in_use",
            "a Profile references this provider"
          );
        }
        const removed = await providers.remove(
          providerId,
          optionalQueryRevision(context.url)
        );
        if (!removed) {
          throw new HttpError(404, "provider_not_found", "provider not found");
        }
        return { status: 200, body: { removed: true } };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/providers/:providerId/check`,
      handler: async (context) => {
        const providerId = context.params["providerId"]!;
        if (providers.get(providerId) === null) {
          throw new HttpError(
            404,
            "provider_not_found",
            "provider not found"
          );
        }
        const body = objectBody(context.body);
        const model = requiredString(body["model"], "model");
        const result = await providers.check(
          providerId,
          {
            model,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          }
        );
        return { status: 200, body: result };
      },
    },
  ];
}
