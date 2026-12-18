"""Draw the original questions shipped with the project. Runs on macOS."""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


HERE = Path(__file__).resolve().parent
FONTS = Path("/System/Library/Fonts/Supplemental")
FONT = ImageFont.truetype(str(FONTS / "Arial.ttf"), 30)
BOLD = ImageFont.truetype(str(FONTS / "Arial Bold.ttf"), 30)
SMALL = ImageFont.truetype(str(FONTS / "Arial.ttf"), 25)
INK = "#202732"
WIDTH = 1160


class Screenshot:
    def __init__(self):
        self.image = Image.new("RGB", (WIDTH, 1800), "#ffffff")
        self.draw = ImageDraw.Draw(self.image)
        self.y = 42

    def text(self, text, font=FONT, fill=INK):
        line = []
        width = 0
        for word in text.split():
            advance = self.draw.textlength(word + " ", font=font)
            if line and width + advance > WIDTH - 126:
                self.draw.text((62, self.y), " ".join(line), font=font, fill=fill)
                line, width = [], 0
                self.y += 43
            line.append(word)
            width += advance
        if line:
            self.draw.text((62, self.y), " ".join(line), font=font, fill=fill)
        self.y += 45

    def options(self, items, correct="", selected=""):
        self.y += 7
        for index, option in enumerate(items):
            label = chr(ord("A") + index)
            if label == correct or label == selected:
                fill = "#e0f1e7" if label == correct else "#f8e6e5"
                self.draw.rounded_rectangle((47, self.y - 5, WIDTH - 47, self.y + 41), radius=8, fill=fill)
            self.text(f"{label}. {option}")
            self.y += 9

    def feedback(self, correct, selected, explanation):
        self.y += 10
        self.text(f"Correct answer: {correct}", SMALL, "#236443")
        self.text(f"Your answer: {selected}", SMALL, "#a54138")
        self.text(f"Explanation: {explanation}", SMALL)
        self.y += 16

    def save(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.image.crop((0, 0, WIDTH, self.y + 25)).save(path, quality=95)


def quant():
    image = Screenshot()
    image.text("Question 1", BOLD)
    image.text("If x = −3/4, what is the value of x² + 1/16?")
    image.options(["1/2", "5/8", "3/4", "9/16", "1"], "B", "D")
    image.feedback("B", "D", "Squaring −3/4 gives 9/16. Adding 1/16 gives 10/16, or 5/8.")
    image.save(HERE / "screenshots/Quant/fractions.png")


def verbal_cr():
    image = Screenshot()
    image.text("Question 1", BOLD)
    image.text("The town added an express bus last spring.", BOLD)
    image.text("Downtown car traffic fell by 12 percent after the route began.")
    image.text("A council member concludes that the route caused the drop in traffic.")
    image.y += 10
    image.text("Which of the following, if true, most seriously weakens the argument?")
    image.options([
        "The buses have bicycle racks.",
        "The town published the bus schedule in advance.",
        "Some residents have asked for weekend service.",
        "A major downtown employer moved to a suburb that spring.",
        "The express bus is faster than the regular bus.",
    ], "D", "C")
    image.feedback("D", "C", "The move supplies another cause for the drop in downtown traffic.")
    image.save(HERE / "screenshots/Verbal/express-bus.jpg")


def verbal_rc():
    image = Screenshot()
    image.text("Passage:", BOLD)
    image.text("In a two-year study, ecologists compared native bee visits in city gardens. Gardens with many flower species received more bee visits in spring.")
    image.text("During late summer, the timing of flowering mattered more than the number of species. The team cautioned that it had studied gardens in only one city.")
    image.y += 19
    image.text("Question 1", BOLD)
    image.text("What is the main purpose of the passage?")
    image.options([
        "To describe how different factors affected bee visits across seasons",
        "To list all bee species found in urban gardens",
        "To explain why no flowers grow well in late summer",
        "To argue that gardening has no effects on bees",
        "To present a nationwide count of native bees",
    ], "A", "D")
    image.feedback("A", "D", "The passage contrasts the spring finding with the late-summer finding.")
    image.text("Question 2", BOLD)
    image.text("Which limitation did the researchers explicitly acknowledge?")
    image.options([
        "They gathered no spring data.",
        "They counted only one bee species.",
        "Their observations came from a single city.",
        "They did not identify any flower species.",
        "Their study lasted less than one year.",
    ], "C", "B")
    image.feedback("C", "B", "The last sentence limits the geographic scope to one city.")
    image.save(HERE / "screenshots/Verbal/city-gardens.webp")


def data_insights():
    image = Screenshot()
    image.text("Question 1", BOLD)
    image.text("According to the chart, on which day did the warehouse pack 600 orders?")
    image.options(["Monday", "Tuesday", "Wednesday", "Monday and Tuesday", "Not enough information"], "C", "B")
    image.text("Figure:", BOLD)
    top = image.y + 8
    image.draw.rectangle((62, top, 810, top + 295), outline="#cbd4df", width=2)
    image.draw.text((83, top + 12), "Packed orders (hundreds)", font=BOLD, fill=INK)
    for n in range(0, 9, 2):
        y = top + 247 - n * 22
        image.draw.line((130, y, 764, y), fill="#d8e0e8", width=2)
        image.draw.text((93, y - 13), str(n), font=SMALL, fill=INK)
    for x, value, name in [(225, 4, "Mon"), (429, 7, "Tue"), (633, 6, "Wed")]:
        image.draw.rectangle((x, top + 247 - 22 * value, x + 67, top + 246), fill="#34578f")
        image.draw.text((x + 6, top + 252), name, font=SMALL, fill=INK)
    image.y = top + 305
    image.feedback("C", "B", "Wednesday is at six hundreds, which is 600 orders.")
    image.save(HERE / "screenshots/DI/warehouse-chart.png")


def edge_cases():
    image = Screenshot()
    image.text("Question 1", BOLD)
    image.text("If k is an integer and −2 < k < 3, how many values can k take?")
    image.options(["3", "4", "5"], "B")
    image.save(HERE / "edge-cases/Quant/cropped.png")
    (HERE / "edge-cases/damaged.jpg").write_bytes(b"\xff\xd8\xff\xe0")


if __name__ == "__main__":
    quant()
    verbal_cr()
    verbal_rc()
    data_insights()
    edge_cases()
