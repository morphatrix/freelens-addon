import { Renderer } from "@freelensapp/extensions";
import { PROXMOX_ICON } from "../../common/catalog";

const { Icon } = Renderer.Component;

export interface ProxmoxPageProps {
  ipc: unknown;
}

export function ProxmoxPage(_props: ProxmoxPageProps) {
  return (
    <div className="flex column gaps pl-5 pr-5 pt-5">
      <h2 className="flex items-center gaps">
        <Icon material={PROXMOX_ICON} />
        <span>Proxmox</span>
      </h2>
      <p>Aucun hôte Proxmox</p>
    </div>
  );
}
