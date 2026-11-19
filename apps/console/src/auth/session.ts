/** Process-wide console credential for the current tab. */
export { createAuthStore } from "@ludens/console/auth/store";
export type { AuthSnapshot, AuthStore } from "@ludens/console/auth/store";

import { createAuthStore } from "@ludens/console/auth/store";

export const authStore = createAuthStore();
