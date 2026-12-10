/** Process-wide console credential for the current tab. */
export { createAuthStore } from "@ludensagent/web/auth/store";
export type { AuthSnapshot, AuthStore } from "@ludensagent/web/auth/store";

import { createAuthStore } from "@ludensagent/web/auth/store";

export const authStore = createAuthStore();
