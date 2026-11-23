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
 * The P7 spatial resource is available only when the deployment declares an
 * explicit world generation (`LUDENS_WORLD_GENERATION` or the `worldGeneration`
 * control-plane config field). The implicit `default` generation is never
 * treated as a declared generation, so without it the adapter still samples
 * and stores facts privately but the Session exposes no spatial resource.
 */

import { defineAdapterCatalog } from "@ludens/composition/packages";
import { createMinecraftAdapterModule } from "@ludens/minecraft-adapter/module";

export default defineAdapterCatalog([
  createMinecraftAdapterModule({
    visibility: {},
    entities: {},
    sound: {},
  }),
]);
