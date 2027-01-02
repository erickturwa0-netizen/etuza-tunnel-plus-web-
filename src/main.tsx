import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import CloudConfigLanding from "./CloudConfigLanding";
import "./styles.css";

const segments = window.location.pathname.split("/").filter(Boolean);
const isCloudConfigLink = segments.length === 2 && segments[0] === "c";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isCloudConfigLink ? <CloudConfigLanding /> : <App />}
  </React.StrictMode>
);
