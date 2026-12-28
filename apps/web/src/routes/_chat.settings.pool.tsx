import { createFileRoute } from "@tanstack/react-router";

import { PoolSettingsPanel } from "../components/settings/pool/PoolSettingsPanel";

export const Route = createFileRoute("/_chat/settings/pool")({ component: PoolSettingsPanel });
