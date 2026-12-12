import { describe, expect, it, vi } from "vitest";
import { uploadEach } from "./upload-each";

describe("uploadEach", () => {
  const file = (name: string) => new File(["x"], name);

  // A later file's success hid an earlier one's failure.
  it("tries every file and says which did not upload, even when a later one did", async () => {
    const upload = vi.fn()
      .mockRejectedValueOnce(new Error("File too large"))
      .mockRejectedValueOnce(new Error("Unsupported file type"))
      .mockResolvedValueOnce({ id: "ok" });
    const message = await uploadEach([file("huge.zip"), file("tool.exe"), file("photo.png")], upload);
    expect(upload).toHaveBeenCalledTimes(3);
    expect(message).toBe("2 files didn't upload. huge.zip: File too large · tool.exe: Unsupported file type");
  });

  it("names the one file that failed, and says nothing when all went up", async () => {
    expect(await uploadEach([file("a.png"), file("b.png")], vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Server unreachable")))).toBe("b.png: Server unreachable");
    expect(await uploadEach([file("a.png")], vi.fn().mockResolvedValue({}))).toBeNull();
  });
});
