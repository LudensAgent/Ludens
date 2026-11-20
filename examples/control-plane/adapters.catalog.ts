/**
 * Example static adapter catalog for `ludens serve`.
 *
 * A deployment replaces this file with its own statically linked modules.
 * Nothing here is loaded from a package manifest.
 */

import { defineAdapterCatalog } from "@ludens/composition/packages";
import { createGridworldAdapterModule } from "@ludens/gridworld-adapter";

export default defineAdapterCatalog([createGridworldAdapterModule()]);
