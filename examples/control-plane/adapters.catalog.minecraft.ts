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
 * The opt-in visibility sampler is intentionally not enabled here: the
 * deployment's world identity uses the implicit `default` generation, and the
 * spatial bridge correctly refuses to bind a production space to it.
 */

import { defineAdapterCatalog } from "@ludens/composition/packages";
import { minecraftAdapterModule } from "@ludens/minecraft-adapter/module";

export default defineAdapterCatalog([minecraftAdapterModule]);
