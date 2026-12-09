import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@ludensagent/console/app";
import "@ludensagent/console/styles/base.css";

const root = document.getElementById("root");
if (!root) throw new Error("The console root element is missing.");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
