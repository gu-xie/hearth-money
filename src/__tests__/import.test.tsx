import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../App";

describe("Monarch Money Sample Import Flow", () => {
  it("loads sample Monarch CSV, detects duplicates, and commits only new rows", async () => {
    render(<App initialRoute="import" />);

    const loadBtn = await screen.findByRole("button", { name: /Load Sample Monarch Export/i });
    fireEvent.click(loadBtn);

    // Wait for preview table and duplicate detection badges
    await screen.findByText("Import Preview");
    expect(screen.getByText(/Duplicates Detected/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View transactions" }));
    expect((await screen.findAllByText("REI Co-op")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Review import" }));

    // Commit new rows
    const commitBtn = screen.getByRole("button", { name: /Commit \d+ New Rows/i });
    fireEvent.click(commitBtn);

    await waitFor(() => {
      expect(screen.getByText("Import Committed")).toBeInTheDocument();
    });
  });
});
