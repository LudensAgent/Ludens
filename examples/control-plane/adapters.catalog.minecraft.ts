/**
 * Example static adapter catalog for a Minecraft deployment.
 *
 * This file is a template, not part of the default gridworld example. It
 * requires `@ludens/minecraft-adapter` to be installed in the deployment
 * (`npm install --save-exact <path-to>/ludens-minecraft-adapter-0.1.0.tgz`)
 * before `ludens serve` can load it.
 *
 * Nothing here is loaded from a package manifest. The adapter runtime is a
 * builtin static import and the catalog is the trust source.
 *
 * This deployment opts into the perception features: geometric block
 * visibility written to the adapter's spatial memory, fresh entity visibility,
 * and short-lived protocol sound clues. The generic adapter package still
 * defaults every sampler to off; other games and deployments are unaffected.
 *
 * The P7 spatial resource binds to the Session's world generation (including
 * `default`) once the adapter reports an observed dimension. The wider read
 * window covers nearby terrain and trees around the player's live feet.
 *
 * Optional CurioObserver / read-only Mineflayer observer integration:
 * Configure per-Session `connection.observerEnabled: true` (and optional
 * `observerHost` / `observerPort`), and wire `observerBridgeFactory` below:
 *
 *   import * as curioMineflayer from "@curio-observer/mineflayer";
 *   import { createCurioObserverMineflayerBridgeFactory } from "@ludens/minecraft-adapter/observer";
 *
 *   observerBridgeFactory: createCurioObserverMineflayerBridgeFactory(curioMineflayer)
 *
 * This attaches `@curio-observer/mineflayer` on `ready`, exposes loopback
 * `/api/observer/stream`, `/api/observer/surface-spot`, and `/api/observer/health`,
 * and keeps Ludens Core completely Mineflayer-free.
 */

import { defineAdapterCatalog } from "@ludens/composition/packages";
import { createMinecraftAdapterModule } from "@ludens/minecraft-adapter/module";

export default defineAdapterCatalog([
  createMinecraftAdapterModule({
    visibility: {},
    entities: {},
    sound: {},
    spatialReadWindow: {
      min: [-64, -64, -64],
      max: [64, 96, 64],
    },
  }),
]);
