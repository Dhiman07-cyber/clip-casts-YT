import { render, screen } from "@testing-library/react";
import { YOUTUBE_ICON_MIN_SIZE, YouTubeIcon } from "./youtube-icon";

it("draws the inline YouTube icon at minimum size, as a link back to YouTube", () => {
  render(<YouTubeIcon size={YOUTUBE_ICON_MIN_SIZE} href="https://www.youtube.com/shorts/abc" />);
  const svg = screen.getByRole("img", { name: "YouTube" });
  expect(svg).toHaveAttribute("data-youtube-icon", "red");
  const link = screen.getByRole("link", { name: "YouTube" });
  expect(link).toHaveAttribute("href", "https://www.youtube.com/shorts/abc");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
});

it("writes the name instead of shrinking the icon below 100px", () => {
  render(<YouTubeIcon size={24} href="https://www.youtube.com/shorts/abc" />);
  expect(YOUTUBE_ICON_MIN_SIZE).toBe(100);
  expect(screen.queryByRole("img")).toBeNull();
  const link = screen.getByRole("link", { name: "YouTube" });
  expect(link).toHaveTextContent("YouTube");
  expect(link).toHaveAttribute("href", "https://www.youtube.com/shorts/abc");
});

it("writes a plain name inside links and buttons, and nothing next to a printed name", () => {
  const { container, rerender } = render(<YouTubeIcon href={null} />);
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(container).toHaveTextContent("YouTube");
  rerender(<YouTubeIcon labelled />);
  expect(container).toBeEmptyDOMElement();
});
