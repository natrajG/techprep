import React from "react";
import { createRoot } from "react-dom/client";
import Root from "./Root";
import ScreenAssessment from "./ScreenAssessment";
import "./design-system.css";

if (!window.desktop) document.documentElement.classList.add("tp-browser");

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    {window.assessment && new URLSearchParams(location.search).get("assessment") === "1" ? <ScreenAssessment /> : <Root />}
  </React.StrictMode>
);
