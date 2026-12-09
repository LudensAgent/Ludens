/**
 * Agent Profile routes (F4-T2).
 *
 * Persona and goal text pass through unchanged; only length and encoding are
 * validated by the F3 store. Secrets are validated before any Profile write,
 * stored apart, and reported only as a mask/presence flag.
 */

import type {
  AgentProfile,
  AgentProfileDraft,
  ProfileStore,
  SessionSpecStore,
  ProfileSecret,
} from "@ludensagent/composition/profiles";
import { validateProfileSecret } from "@ludensagent/composition/profiles";
import type { SessionStateStore } from "@ludensagent/composition/session-state";
import { API_PREFIX } from "@ludensagent/control-plane/api-types";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import { paginate } from "@ludensagent/control-plane/pagination";
import {
  objectBody,
  optionalQueryRevision,
  optionalRevision,
  pageInput,
} from "@ludensagent/control-plane/route-utils";

const CLOSED_PHASES: ReadonlySet<string> = new Set(["stopped", "failed"]);

export interface ProfileRoutesOptions {
  readonly profiles: ProfileStore;
  readonly specs: SessionSpecStore;
  readonly states: SessionStateStore;
}

function secretOf(body: Record<string, unknown>): ProfileSecret | undefined {
  return body["secret"] === undefined
    ? undefined
    : validateProfileSecret(body["secret"]);
}

export function createProfileRoutes(
  options: ProfileRoutesOptions
): readonly ControlRoute[] {
  const { profiles, specs, states } = options;

  const view = async (profile: AgentProfile) => ({
    ...profile,
    hasApiKey: (await profiles.getSecret(profile.profileId))?.apiKey !== undefined,
  });

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/profiles`,
      handler: async (context) => ({
        status: 200,
        body: paginate(
          await Promise.all((await profiles.list()).map(view)),
          pageInput(context.url)
        ),
      }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/profiles`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const secret = secretOf(body);
        const created = await profiles.create(
          body["profile"] as AgentProfileDraft
        );
        if (secret !== undefined) {
          try {
            await profiles.setSecret(created.profileId, secret);
          } catch (error) {
            await profiles
              .remove(created.profileId, created.revision)
              .catch(() => undefined);
            throw error;
          }
        }
        return { status: 201, body: await view(created) };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/profiles/:profileId`,
      handler: async (context) => {
        const profile = await profiles.get(context.params["profileId"]!);
        if (profile === null) {
          throw new HttpError(404, "profile_not_found", "profile not found");
        }
        return { status: 200, body: await view(profile) };
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/profiles/:profileId`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const revision = optionalRevision(body["revision"]);
        if (revision === undefined) {
          throw new HttpError(400, "invalid_input", "revision is required");
        }
        const secret = secretOf(body);
        const profileId = context.params["profileId"]!;
        const previousSecret =
          secret === undefined ? null : await profiles.getSecret(profileId);
        const updated = await profiles.update(
          profileId,
          revision,
          body["profile"] as AgentProfileDraft
        );
        if (secret !== undefined) {
          try {
            await profiles.setSecret(updated.profileId, secret);
          } catch (error) {
            if (previousSecret === null) {
              await profiles.setSecret(profileId, {}).catch(() => undefined);
            } else {
              await profiles
                .setSecret(profileId, previousSecret)
                .catch(() => undefined);
            }
            throw error;
          }
        }
        return { status: 200, body: await view(updated) };
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/profiles/:profileId`,
      handler: async (context) => {
        const profileId = context.params["profileId"]!;
        const referenced =
          (await specs.list()).some(
            (spec) => spec.profileId === profileId
          ) ||
          (await states.list()).some(
            (record) =>
              record.profileId === profileId &&
              !CLOSED_PHASES.has(record.phase)
          );
        if (referenced) {
          throw new HttpError(
            409,
            "profile_in_use",
            "a Session references this Profile"
          );
        }
        const revision = optionalQueryRevision(context.url);
        const removed = await profiles.remove(profileId, revision);
        if (!removed) {
          throw new HttpError(404, "profile_not_found", "profile not found");
        }
        return { status: 200, body: { removed: true } };
      },
    },
  ];
}
