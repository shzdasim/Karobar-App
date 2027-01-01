import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { normalizeDistributionContext } from "./licenceStatus.js";

// Distribution context for the customer/invoice slice. Primary source is
// useSaleSystem() (businessMode / hasDistribution / distributionEntitled /
// licenceMode, exposed by the shell slice); GET /api/distribution/context
// fills customer_types / doctor_label / warn_days / print toggle and acts
// as a fallback while either slice is still landing. A failed context
// fetch (retail shop, endpoint not there yet) simply leaves retail
// behaviour untouched.
let contextCache = null;
let contextPromise = null;

function fetchDistributionContext() {
  if (contextCache) return Promise.resolve(contextCache);
  if (!contextPromise) {
    contextPromise = axios
      .get("/api/distribution/context")
      .then((res) => {
        contextCache = res.data ?? null;
        return contextCache;
      })
      .catch(() => null)
      .finally(() => {
        contextPromise = null;
      });
  }
  return contextPromise;
}

if (typeof window !== "undefined") {
  window.addEventListener("settingsChanged", () => {
    contextCache = null;
  });
}

export function useDistributionContext() {
  const saleSystem = useSaleSystem() || {};
  const [contextResponse, setContextResponse] = useState(contextCache);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetchDistributionContext().then((data) => {
        if (!cancelled && data) setContextResponse(data);
      });
    load();
    window.addEventListener("settingsChanged", load);
    return () => {
      cancelled = true;
      window.removeEventListener("settingsChanged", load);
    };
  }, []);

  return useMemo(
    () => normalizeDistributionContext(saleSystem, contextResponse),
    // saleSystem identity changes with the provider value; its distribution
    // fields are what matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      saleSystem.businessMode,
      saleSystem.business_mode,
      saleSystem.hasDistribution,
      saleSystem.distributionEntitled,
      saleSystem.licenceMode,
      saleSystem.distribution,
      contextResponse,
    ]
  );
}

const asList = (data) =>
  Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];

/** Towns (with areas), salesmen, med reps + doctors; only when enabled. */
export function useDistributionMasters(enabled) {
  const [towns, setTowns] = useState([]);
  const [salesmen, setSalesmen] = useState([]);
  const [medReps, setMedReps] = useState([]);
  const [doctors, setDoctors] = useState([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setLoading(true);
    Promise.allSettled([
      axios.get("/api/distribution/towns"),
      axios.get("/api/distribution/salesmen"),
      axios.get("/api/distribution/med-reps?active=1"),
      axios.get("/api/distribution/doctors?active=1"),
    ]).then(([townsRes, salesmenRes, medRepsRes, doctorsRes]) => {
      if (cancelled) return;
      if (townsRes.status === "fulfilled") setTowns(asList(townsRes.value.data));
      if (salesmenRes.status === "fulfilled") setSalesmen(asList(salesmenRes.value.data));
      if (medRepsRes.status === "fulfilled") setMedReps(asList(medRepsRes.value.data));
      if (doctorsRes.status === "fulfilled") setDoctors(asList(doctorsRes.value.data));
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return { towns, salesmen, medReps, doctors, loading };
}

export const townAreas = (town) =>
  Array.isArray(town?.areas) ? town.areas : [];

export const townDefaultSalesmanId = (town) =>
  town?.default_salesman_id ?? town?.salesman_id ?? town?.distribution_salesman_id ?? "";

export const masterName = (list, id, fallback = "") => {
  if (id === null || id === undefined || id === "") return fallback;
  const found = (list || []).find((x) => String(x.id) === String(id));
  return found?.name || fallback;
};
