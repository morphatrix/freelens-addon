import { svgDataUri, VSPHERE_MARK_SVG } from "../../common/logo";

export function VspherePage() {
  return (
    <div className="flex column gaps" style={{ padding: 16 }}>
      <div className="flex items-center gaps">
        <img src={svgDataUri(VSPHERE_MARK_SVG)} width={24} height={24} alt="" />
        <h2>vSphere</h2>
      </div>
      <div>Aucun vCenter</div>
    </div>
  );
}
