import { fileURLToPath } from "node:url";

export const motiveArt = {
  version: 1, width: 900, height: 1200, quality: 96,
  assets: fileURLToPath(new URL("../../../assets/marketplaces/motive/v1/", import.meta.url)),
  backgroundSha: "c0db54edecf942f828ecb07024180df478aecdc6a4ea655e46cca3dbd2658582",
  background: "background.png",
  bottles: {
    1: "bottle-small.png", 3: "bottle-small.png", 5: "bottle-small.png", 10: "bottle-small.png",
    20: "bottle-medium.png", 30: "bottle-medium.png", 50: "bottle-large.png",
  },
  guides: { M: ["men.png"], W: ["women.png"], U: ["men.png", "women.png"] },
  font: "Arial, Helvetica, sans-serif", ivory: "#fffaf3", black: "#0b0611",
  name: { centerY: 126, width: 610, size: 56, min: 26, lines: 2, lineHeight: 1.04, height: 80 },
  bottle: { centerX: 450, bottom: 936, width: 335, height: 660 },
  ambient: { spread: 1.32, radiusY: 21, offsetY: -8, blur: 13, opacity: 0.76 },
  contact: { spread: 1.035, radiusY: 15, offsetY: -12, blur: 2.8, opacity: 0.98 },
  reflection: { height: 80, overlap: 10, blur: 1.7, opacity: 0.30 },
  badge: { centerX: 488, centerY: 220, size: 43 },
};
