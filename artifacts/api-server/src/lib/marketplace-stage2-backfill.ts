export const STAGE_2_CONFIRMATION = "APPLY NABYA STAGE 2";

export const historicalDriverProfiles = [
  {
    driverId: "driver-maya",
    name: "Maya Chen",
    vehicle: "Toyota Corolla Hybrid",
    registration: "NBY-204",
    services: ["food", "pharmacy", "grocery", "parcel", "laundry", "shopping", "rides"],
  },
  {
    driverId: "driver-liam",
    name: "Liam Osei",
    vehicle: "Kia Niro",
    registration: "NBY-817",
    services: ["food", "pharmacy", "grocery", "parcel", "laundry", "shopping"],
  },
  {
    driverId: "driver-ava",
    name: "Ava Williams",
    vehicle: "Tesla Model 3",
    registration: "EV-529",
    services: ["parcel", "shopping", "rides"],
  },
] as const;

export const historicalProviderProfiles = [
  { providerId: "rest-harbour", name: "Harbour Kitchen", kind: "food", services: ["Restaurant meals"] },
  { providerId: "pharm-green", name: "Green Cross Pharmacy", kind: "pharmacy", services: ["Over-the-counter pharmacy items"] },
  { providerId: "grocery-market", name: "Market Corner Grocer", kind: "grocery", services: ["Grocery delivery"] },
  { providerId: "parcel-local", name: "Local Link Couriers", kind: "parcel", services: ["Parcel pickup", "Tracked local delivery"] },
  { providerId: "laundry-fresh", name: "Fresh Fold Laundry", kind: "laundry", services: ["Pickup", "Delivery", "Express wash"] },
  { providerId: "trades-spark", name: "Spark & Flow Electrical", kind: "trades", services: ["Safety checks", "Light fittings", "Repairs"] },
  { providerId: "trades-home", name: "Neighbourhood Home Services", kind: "trades", services: ["Tap repairs", "Assembly", "Maintenance"] },
  { providerId: "shopping-boutique", name: "Harbour Boutique", kind: "shopping", services: ["Personal shopping", "Gift wrapping"] },
] as const;

const historicalDriverProfileIds = new Set(
  historicalDriverProfiles.map((profile) => profile.driverId),
);
const historicalProviderProfileIds = new Set(
  historicalProviderProfiles.map((profile) => profile.providerId),
);

export function isHistoricalDriverProfileId(driverId: string) {
  return historicalDriverProfileIds.has(
    driverId as (typeof historicalDriverProfiles)[number]["driverId"],
  );
}

export function isHistoricalProviderProfileId(providerId: string) {
  return historicalProviderProfileIds.has(
    providerId as (typeof historicalProviderProfiles)[number]["providerId"],
  );
}

export type Stage2Assignment = {
  id: string;
  canonicalId: string | null;
  legacyId: string | null;
};

export type Stage2AuditInput = {
  existingDriverProfileIds: string[];
  existingProviderProfileIds: string[];
  driverAccountIds: string[];
  providerAccountIds: string[];
  orders: Stage2Assignment[];
  rides: Stage2Assignment[];
  orderProviderIds: string[];
};

export function planStage2Backfill(input: Stage2AuditInput) {
  const driverAllowlist = new Set<string>(
    historicalDriverProfiles.map((row) => row.driverId),
  );
  const providerAllowlist = new Set<string>(
    historicalProviderProfiles.map((row) => row.providerId),
  );
  const existingDrivers = new Set(input.existingDriverProfileIds);
  const existingProviders = new Set(input.existingProviderProfileIds);
  const blockers: string[] = [];

  const inspectAssignments = (label: string, rows: Stage2Assignment[]) => {
    const eligible: string[] = [];
    for (const row of rows) {
      if (row.canonicalId && row.legacyId && row.canonicalId !== row.legacyId) {
        blockers.push(`${label} ${row.id} has conflicting canonical and legacy driver IDs`);
      } else if (!row.canonicalId && row.legacyId) {
        if (driverAllowlist.has(row.legacyId)) eligible.push(row.id);
        else blockers.push(`${label} ${row.id} has unaudited legacy driver ID ${row.legacyId}`);
      } else if (!row.canonicalId && !row.legacyId) {
        // Unassigned records are valid and intentionally remain unassigned.
      }
    }
    return eligible;
  };

  for (const providerId of input.orderProviderIds) {
    if (!providerAllowlist.has(providerId) && !existingProviders.has(providerId)) {
      blockers.push(`Order references unaudited provider ID ${providerId}`);
    }
  }
  for (const driverId of input.driverAccountIds) {
    if (!driverAllowlist.has(driverId) && !existingDrivers.has(driverId)) {
      blockers.push(`Driver account references unaudited driver ID ${driverId}`);
    }
  }
  for (const providerId of input.providerAccountIds) {
    if (!providerAllowlist.has(providerId) && !existingProviders.has(providerId)) {
      blockers.push(`Provider account references unaudited provider ID ${providerId}`);
    }
  }

  const orderIds = inspectAssignments("Order", input.orders);
  const rideIds = inspectAssignments("Ride", input.rides);
  return {
    blockers: [...new Set(blockers)].sort(),
    createDriverProfileIds: historicalDriverProfiles
      .filter((row) => !existingDrivers.has(row.driverId))
      .map((row) => row.driverId),
    createProviderProfileIds: historicalProviderProfiles
      .filter((row) => !existingProviders.has(row.providerId))
      .map((row) => row.providerId),
    preserveDriverAccountIds: input.driverAccountIds.filter((id) => driverAllowlist.has(id)),
    preserveProviderAccountIds: input.providerAccountIds.filter((id) => providerAllowlist.has(id)),
    orderIds,
    rideIds,
  };
}