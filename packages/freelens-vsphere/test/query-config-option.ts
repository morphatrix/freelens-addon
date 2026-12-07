/** Measured on the lab vCenter 8 (QueryConfigOption on the EnvironmentBrowser of domain-s10): id, recommendedSCSIController, recommendedEthernetCard. */
export const MEASURED: ReadonlyArray<readonly [string, string, string]> = [
  ["windows2022srvNext_64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["windows2019srvNext_64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["windows2019srv_64Guest", "VirtualLsiLogicSASController", "VirtualE1000e"],
  ["windows9_64Guest", "VirtualLsiLogicSASController", "VirtualE1000e"],
  ["rhel9_64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["rhel8_64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["centos9_64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["ubuntu64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["other5xLinux64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["debian12_64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["debian11_64Guest", "ParaVirtualSCSIController", "VirtualVmxnet3"],
  ["otherGuest64", "VirtualLsiLogicController", "VirtualE1000e"],
];

/** QueryConfigOption response built from the measured table. */
export const QUERY_CONFIG_OPTION = `<QueryConfigOptionResponse><returnval>${MEASURED.map(
  ([id, scsi, nic]) =>
    `<guestOSDescriptor><id>${id}</id><family>x</family><fullName>x</fullName>` +
    `<recommendedSCSIController>${scsi}</recommendedSCSIController><recommendedEthernetCard>${nic}</recommendedEthernetCard></guestOSDescriptor>`,
).join("")}</returnval></QueryConfigOptionResponse>`;
