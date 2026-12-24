#!/usr/bin/env python3
"""Offline headless-Chromium acceptance check for the PIN entry control."""

from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
PIN_ENTRY = (ROOT / "public/assets/pin-entry.js").resolve()
MASK = "•"


def require(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def state(page):
    return page.evaluate(
        """() => {
          const input = document.querySelector('#pin');
          const nativeGetter = Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype, 'value'
          ).get;
          const renderedValue = nativeGetter.call(input);
          return {
            businessLength: input.value.length,
            renderedValue,
            hasDigitInRenderedValue: /[0-9]/.test(renderedValue),
            hasPasswordInput: document.querySelectorAll('input[type="password"]').length > 0,
            hasValueAttribute: input.hasAttribute('value'),
            hasNameAttribute: input.hasAttribute('name'),
            isHtmlInput: input instanceof HTMLInputElement,
          };
        }"""
    )


def assert_masked(page, expected_length: int, label: str) -> None:
    snapshot = state(page)
    require(snapshot["isHtmlInput"], f"{label}: 控件不是 HTMLInputElement")
    require(snapshot["businessLength"] == expected_length, f"{label}: 业务值长度不正确")
    require(snapshot["renderedValue"] == MASK * expected_length, f"{label}: 原生 value 不是掩码")
    require(not snapshot["hasDigitInRenderedValue"], f"{label}: 原生 value 含数字")
    require(not snapshot["hasPasswordInput"], f"{label}: 页面出现 password 元素")
    require(not snapshot["hasValueAttribute"], f"{label}: 出现明文 value 属性")
    require(not snapshot["hasNameAttribute"], f"{label}: 出现可能触发密码识别的 name 属性")


def main() -> int:
    html_template = """<!doctype html>
<meta charset="utf-8">
<form id="form" autocomplete="off"></form>
<script type="module">
  import {createPinEntry} from %r;

  const h = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'on') {
        for (const [event, listener] of Object.entries(value)) {
          node.addEventListener(event, listener);
        }
      } else if (value === true) {
        node.setAttribute(key, '');
      } else if (value !== false && value !== null && value !== undefined) {
        node.setAttribute(key, String(value));
      }
    }
    node.append(...children);
    return node;
  };

  const input = createPinEntry(h, {
    id: 'pin',
    class: 'pin-entry-check',
    'aria-label': '六位 PIN',
    autocomplete: 'off',
  });
  document.querySelector('#form').append(input);
  window.__pinEntryReady = true;
</script>
"""

    with TemporaryDirectory(prefix="pin-entry-check-") as temp_dir:
        page_path = Path(temp_dir) / "pin-entry-check.html"
        page_path.write_text(html_template % "/assets/pin-entry.js", encoding="utf-8")

        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(headless=True)
                page = browser.new_page()
                def route_local(route):
                    if route.request.url == "https://pin.invalid/":
                        return route.fulfill(content_type="text/html",body=page_path.read_text())
                    if route.request.url == "https://pin.invalid/assets/pin-entry.js":
                        return route.fulfill(content_type="text/javascript",body=PIN_ENTRY.read_text())
                    route.abort()
                page.route("**/*",route_local)
                page.goto("https://pin.invalid/", wait_until="load")
                page.wait_for_function("window.__pinEntryReady === true")
                page.locator("#pin").focus()

                assert_masked(page, 0, "初始状态")

                # Fictional digits only. They are never printed.
                page.keyboard.type("123456")
                assert_masked(page, 6, "键盘输入")

                before_replacement = page.evaluate("document.querySelector('#pin').value")
                page.keyboard.press("ArrowLeft")
                page.keyboard.press("ArrowLeft")
                page.keyboard.press("9")
                after_replacement = page.evaluate("document.querySelector('#pin').value")
                require(before_replacement != after_replacement, "左移替换未改变业务值")
                assert_masked(page, 6, "左移替换")

                page.keyboard.press("Backspace")
                assert_masked(page, 5, "退格删除")

                page.evaluate(
                    """() => {
                      const input = document.querySelector('#pin');
                      const transfer = new DataTransfer();
                      transfer.setData('text/plain', '84');
                      input.dispatchEvent(new ClipboardEvent('paste', {
                        bubbles: true,
                        cancelable: true,
                        clipboardData: transfer,
                      }));
                    }"""
                )
                assert_masked(page, 6, "粘贴输入")

                page.keyboard.press("ControlOrMeta+A")
                page.keyboard.press("Backspace")
                assert_masked(page, 0, "清空")

                browser.close()
        except (AssertionError, PlaywrightError) as error:
            print(f"FAIL: {error}")
            return 1

    print("PASS: pin-entry headless Chromium checks")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
