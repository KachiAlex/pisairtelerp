import { describe, it, expect } from "vitest";
import { evaluateComponents } from "@/lib/hr/compensation";

describe("evaluateComponents", () => {
  it("resolves fixed + percent_of_base", () => {
    const { earnings, deductions } = evaluateComponents(
      [
        { name: "Housing", componentType: "earning", amountType: "percent_of_base", amount: 15 },
        { name: "Meal", componentType: "earning", amountType: "fixed", amount: 5000 },
        { name: "Loan", componentType: "deduction", amountType: "fixed", amount: 2000 },
      ],
      { base: 100000, variable: 0 }
    );
    expect(earnings.find((e) => e.name === "Housing")?.amount).toBe(15000);
    expect(earnings.find((e) => e.name === "Meal")?.amount).toBe(5000);
    expect(deductions[0].amount).toBe(2000);
  });

  it("resolves percent_of against named components incl. base/variable", () => {
    const { deductions, resolved } = evaluateComponents(
      [
        { name: "Basic", componentType: "earning", amountType: "percent_of_base", amount: 30 },
        { name: "Housing", componentType: "earning", amountType: "percent_of_base", amount: 15 },
        { name: "Transport", componentType: "earning", amountType: "percent_of_base", amount: 10 },
        {
          name: "Pension",
          componentType: "deduction",
          amountType: "percent_of",
          amount: 8,
          percentOfComponents: ["Basic", "Housing", "Transport"],
        },
      ],
      { base: 100000, variable: 0 }
    );
    // 8% of (30000+15000+10000) = 4400 — Nigerian pension on B+H+T
    expect(deductions[0].amount).toBe(4400);
    expect(resolved.get("Basic")).toBe(30000);
  });

  it("prorates depends_on_payment_days rows only", () => {
    const { earnings } = evaluateComponents(
      [
        { name: "Salary Adj", componentType: "earning", amountType: "fixed", amount: 10000, dependsOnPaymentDays: true },
        { name: "Bonus", componentType: "earning", amountType: "fixed", amount: 2000 },
      ],
      { base: 0, variable: 0, paymentDays: 15, workableDays: 30 }
    );
    expect(earnings.find((e) => e.name === "Salary Adj")?.amount).toBe(5000);
    expect(earnings.find((e) => e.name === "Bonus")?.amount).toBe(2000);
  });

  it("reports cycles and missing refs as anomalies, not crashes", () => {
    const { anomalies } = evaluateComponents(
      [
        { name: "A", componentType: "earning", amountType: "percent_of", amount: 10, percentOfComponents: ["B"] },
        { name: "B", componentType: "earning", amountType: "percent_of", amount: 10, percentOfComponents: ["A"] },
        { name: "C", componentType: "earning", amountType: "percent_of", amount: 10, percentOfComponents: ["Nope"] },
      ],
      { base: 1000, variable: 0 }
    );
    expect(anomalies.some((a) => a.includes("circular or missing"))).toBe(true);
    expect(anomalies.filter((a) => a.includes("could not resolve")).length).toBe(3);
  });
});
