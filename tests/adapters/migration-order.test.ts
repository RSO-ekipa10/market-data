import { describe, expect, it } from "vitest";
import { migrationOrder } from "../../src/adapters/postgres/migrate.js";

describe("the order of migration files", () => {
  it("follows the number, also from three digits to four", () => {
    const names = ["1001_later.sql", "999_last_of_three.sql", "1000_first_of_four.sql", "001_init.sql"];
    expect(migrationOrder(names)).toEqual(["001_init.sql", "999_last_of_three.sql", "1000_first_of_four.sql", "1001_later.sql"]);
  });
});
