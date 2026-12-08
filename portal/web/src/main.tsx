import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { MotionConfig } from "motion/react";
import "./lib/api.js"; // stores a one-click sign-in fragment (#ws=..&token=..) before any route reads settings
import "./app.css";
import "./audit.css";
import "./motion.css";
import { routes } from "./routes";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <RouterProvider router={createBrowserRouter(routes)} />
    </MotionConfig>
  </StrictMode>,
);
