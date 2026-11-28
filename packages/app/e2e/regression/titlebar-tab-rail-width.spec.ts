import { readFileSync } from "node:fs"
import { expect, test } from "@playwright/test"

const tabStyles = readFileSync(new URL("../../src/components/titlebar-tab-nav.css", import.meta.url), "utf8")
const railStyles = readFileSync(new URL("../../src/components/titlebar-vertical-tabs.css", import.meta.url), "utf8")

test("horizontal tab sizing leaves the compact rail button and avatar inside the rail", async ({ page }) => {
  await page.setContent(`
    <style>
      * { box-sizing: border-box; }
      .rail { width: 52px; border-inline-end: 1px solid; }
      .rail-scroll { overflow-y: auto; padding-inline: 4px; }
      .rail-list { display: flex; flex-direction: column; align-items: stretch; }
      .rail-button { display: flex; align-items: center; }
      .avatar { flex: none; width: 16px; height: 16px; }
      .strip-scroll { width: 400px; }
      .strip-list { display: flex; }
    </style>
    <div class="rail" data-titlebar-vertical-tabs>
      <div class="rail-scroll" data-slot="vertical-tabs-scroll">
        <div class="rail-list" data-titlebar-vertical-tab-list>
          <div data-titlebar-vertical-tab-item data-titlebar-tab-slot>
            <button class="rail-button" type="button" aria-label="Rail session" data-titlebar-tab>
              <span class="avatar"></span>
            </button>
          </div>
        </div>
      </div>
    </div>
    <div class="strip-scroll" data-slot="titlebar-tabs-scroll">
      <div class="strip-list" data-titlebar-tab-list>
        <div data-titlebar-tab-slot>Session</div>
        <div data-titlebar-tab-slot data-tab-kind="draft">Draft</div>
      </div>
    </div>
  `)
  await page.addStyleTag({ content: tabStyles + railStyles })

  const geometry = await page.getByRole("button", { name: "Rail session" }).evaluate((button) => {
    const box = button.getBoundingClientRect()
    const list = button.closest("[data-titlebar-vertical-tab-list]")!.getBoundingClientRect()
    const avatar = button.querySelector(".avatar")!.getBoundingClientRect()
    const center = box.left + box.width / 2
    const hit = document.elementFromPoint(center, box.top + box.height / 2)
    return {
      listWidth: list.width,
      buttonWidth: box.width,
      avatarFits: avatar.left >= list.left && avatar.right <= list.right,
      centerHitsButton: button.contains(hit),
    }
  })
  expect(geometry).toEqual({ listWidth: 43, buttonWidth: 43, avatarFits: true, centerHitsButton: true })

  const strip = page.locator("[data-titlebar-tab-list]")
  await expect(strip.locator("[data-titlebar-tab-slot]").first()).toHaveCSS("min-inline-size", "104px")
  await expect(strip.locator('[data-tab-kind="draft"]')).toHaveCSS("min-inline-size", "0px")
})
