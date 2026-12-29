import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

// Last theme, before the first paint (settings load a moment later).
document.documentElement.dataset.theme = localStorage.getItem("easydiff.theme") ?? "dark";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
