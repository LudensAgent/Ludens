/**
 * Example static adapter catalog for `ludens serve`.
 *
 * A deployment replaces this file with its own statically linked modules.
 * Nothing here is loaded from a package manifest.
 */

import { defineAdapterCatalog } from "@ludensagent/composition/packages";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";

export default defineAdapterCatalog([createGridworldAdapterModule()]);
