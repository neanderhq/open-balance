import { expect } from "@playwright/test";

export async function choose(page, name, option) {
  await page.getByRole("combobox", { name }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

export async function fillItemizedDraft(page, { customer, issueDate, dueDate }) {
  await choose(page, "Customer", customer);
  await page.getByLabel("Issue date").fill(issueDate);
  await page.getByLabel("Due date").fill(dueDate);
  await page.getByLabel("Description 1").fill("Implementation services");
  await page.getByLabel("Quantity 1").fill("2");
  await page.getByLabel("Unit price 1").fill("2450.75");
  await page.getByRole("button", { name: "Add line item" }).click();
  await page.getByLabel("Description 2").fill("Support retainer");
  await page.getByLabel("Unit price 2").fill("880.50");
  await expect(page.getByText("Total USD 5,782.00", { exact: true })).toBeVisible();
}

export async function openReminderActivity(page) {
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await expect(page.getByText("Reminder accepted by email provider", { exact: true })).toBeVisible();
}

export async function openPaymentForm(page, reference) {
  await page.getByRole("button", { name: "Record external payment" }).press("Enter");
  const payment = page.getByRole("dialog", { name: "Record external payment" });
  await payment.getByLabel("External payment reference").fill(reference);
  return payment;
}
