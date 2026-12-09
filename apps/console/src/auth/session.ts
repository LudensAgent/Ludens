/** Process-wide console credential for the current tab. */
export { createAuthStore } from "@ludensagent/console/auth/store";
export type { AuthSnapshot, AuthStore } from "@ludensagent/console/auth/store";

import { createAuthStore } from "@ludensagent/console/auth/store";

export const authStore = createAuthStore();
