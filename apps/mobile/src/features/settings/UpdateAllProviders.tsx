import {
  getProviderUpdateRunToastView,
  providerUpdateMachines,
  providerUpdateSummary,
  updateProvidersOn,
} from "@t3tools/client-runtime/provider-update-all";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

/** Updates every provider that is behind on the environments the page covers, as web's button does. */
export function UpdateAllProviders({
  environments,
}: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const machines = providerUpdateMachines(environments);
  // What it set out to update, since a provider leaves the list once its update starts.
  const [updating, setUpdating] = useState<string | null>(null);
  const running = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (machines.length === 0 && updating === null && failure === null) return null;
  const updateAll = async () => {
    if (running.current) return;
    running.current = true;
    setUpdating(providerUpdateSummary(machines));
    setFailure(null);
    const view = getProviderUpdateRunToastView(
      await updateProvidersOn(machines, updateProvider),
      m,
    );
    running.current = false;
    setUpdating(null);
    if (view?.type === "error") setFailure(`${view.title}\n${view.description}`);
  };
  return (
    <SettingsSection>
      <ListActionRow
        icon="arrow.up.circle"
        label={updating === null ? gt`Update all` : gt`Updating…`}
        description={updating ?? providerUpdateSummary(machines)}
        problem={failure ?? undefined}
        loading={updating !== null}
        disabled={machines.length === 0}
        onPress={() => void updateAll()}
      />
    </SettingsSection>
  );
}
