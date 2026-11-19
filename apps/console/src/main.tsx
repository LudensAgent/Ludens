import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@ludens/console/app";
import "@ludens/console/styles/base.css";

const root = document.getElementById("root");
if (!root) throw new Error("The console root element is missing.");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
