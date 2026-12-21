import { describe, expect, it } from "vitest";
import { buildUpstreamRequest, UPSTREAM_ROUTES } from "../../src/upstream/route-registry.js";

describe("UPSTREAM route registry", () => {
  it("encodes the article id as one path segment and forwards only allowed queries", () => {
    const request = buildUpstreamRequest("article", {
      contentSource: "GeneralMotors",
      vehicleId: "100342221",
      articleId: "4481222:17911387",
      bucketName: "Component Location Diagrams",
      articleSubtype: "",
      searchTerm: "",
      ignored: "drop-me",
    }, "https://sites.motor.com");

    expect(request.url).toBe("https://sites.motor.com/m1/api/source/GeneralMotors/vehicle/100342221/article/4481222%3A17911387?bucketName=Component%20Location%20Diagrams&articleSubtype=&searchTerm=");
    expect(request.url).not.toContain("ignored");
    expect(request.method).toBe("GET");
  });

  it("rejects a content source outside the configured allowlist", () => {
    expect(() => buildUpstreamRequest("article", {
      contentSource: "UntrustedSource", vehicleId: "1", articleId: "2",
    }, "https://sites.motor.com", ["GeneralMotors"])).toThrow(/content source/i);
  });

  it("uses POST only for the read-only, scoped Motor engine lookup", () => {
    const routes = Object.values(UPSTREAM_ROUTES);
    expect(routes.filter((route) => route.method !== "GET").map((route) => route.id)).toEqual(["motorVehicleBatch"]);
    expect(routes.some((route) => route.id === "bookmark" || route.id === "feedback")).toBe(false);
    expect(buildUpstreamRequest("motorVehicleBatch", { vehicleIds: ["12345:678"] }, "https://sites.motor.com"))
      .toEqual({ url: "https://sites.motor.com/m1/api/source/Motor/vehicles", method: "POST",
        responseKind: "json", body: '{"vehicleIds":["12345:678"]}' });
    expect(() => buildUpstreamRequest("motorVehicleBatch", { vehicleIds: ["2016:Ford:Expedition"] }, "https://sites.motor.com"))
      .toThrow(/engine references/);
  });

  it("accepts platform lookups only for matching Stellantis references and enabled Motor access", () => {
    const base = "https://sites.motor.com";
    const params = { vehicleId: "2018:FF:500 (FF)" };
    expect(buildUpstreamRequest("stellantisMotorVehicles", params, base).url)
      .toBe(base + "/m1/api/source/Stellantis/2018%3AFF%3A500%20(FF)/motorvehicles");
    expect(() => buildUpstreamRequest("stellantisMotorVehicles", params, base, ["Toyota"])).toThrow(/Motor content source/);
    for (const vehicleId of ["2018:BG:500 (FF)", "2018:FF:500", "2018:FF:a/b (FF)"]) {
      expect(() => buildUpstreamRequest("stellantisMotorVehicles", { vehicleId }, base)).toThrow(/model reference/);
    }
  });

  it("scopes the Ford model mapping to the enabled Motor source", () => {
    const request = buildUpstreamRequest("fordMotorVehicles", { vehicleId: "2016:Ford:Expedition" }, "https://sites.motor.com");
    expect(request.url).toBe("https://sites.motor.com/m1/api/source/Ford/2016%3AFord%3AExpedition/motorvehicles");
    expect(() => buildUpstreamRequest("fordMotorVehicles", { vehicleId: "2016:Ford:Expedition" },
      "https://sites.motor.com", ["GeneralMotors"])).toThrow(/Motor content source/);
    expect(() => buildUpstreamRequest("fordMotorVehicles", { vehicleId: "2016:Ford:%2e%2e%2f" },
      "https://sites.motor.com")).toThrow(/model reference/);
  });

  it("binds the internal Ford name lookup to a mapped Motor engine", () => {
    const params = { vehicleId: "2016:Ford:Expedition", motorVehicleId: "12345:678" };
    expect(buildUpstreamRequest("fordVehicleName", params, "https://sites.motor.com").url)
      .toBe("https://sites.motor.com/m1/api/source/Ford/2016%3AFord%3AExpedition/name?motorVehicleId=12345%3A678");
    expect(() => buildUpstreamRequest("fordVehicleName", params, "https://sites.motor.com", ["GeneralMotors"]))
      .toThrow(/Motor content source/);
    expect(() => buildUpstreamRequest("fordVehicleName", { ...params, motorVehicleId: "Expedition" }, "https://sites.motor.com"))
      .toThrow(/Motor engine reference/);
  });
});
