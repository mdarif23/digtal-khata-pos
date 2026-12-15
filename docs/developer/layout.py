"""A4 print components. All coordinates are points from the upper left."""
import re
from pathlib import Path
import reportlab
from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics as fonts
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.utils import ImageReader
from model import GUIDES, HERE, RELEASE, require

W, H = A4
X, R = 48, W - 48
WIDTH = R - X
INK, TEXT, SOFT = '#172442', '#2a3956', '#465977'
INDIGO, BLUE, LILAC, MINT = '#4535BD', '#312b94', '#efefff', '#82EFCC'
WHITE = '#ffffff'
for face, file in [('Book', 'Vera.ttf'), ('Strong', 'VeraBd.ttf')]:
    fonts.registerFont(TTFont(face, str(Path(reportlab.__file__).parent / 'fonts' / file)))


def wrap(text, face, size, width):
    lines, row = [], ''
    for word in text.split():
        new = f'{row} {word}' if row else word
        if fonts.stringWidth(new, face, size) > width:
            if row:
                lines.append(row)
            row = word
        else:
            row = new
    return lines + [row]


class Page:
    def __init__(self, canvas, title, number, total):
        self.c, self.y = canvas, 0
        self.tags = []
        canvas.reading_order.append(self.tags)
        self.inside = False
        self.title, self.number = title, number
        canvas.bookmarkPage(f'p{number}')
        if number > 1:
            self.text('ezPos', X, 38, 16, 'Strong', INDIGO)
            self.text(title, X+73, 38, 9, 'Strong', SOFT)
            self.text('DEVELOPERS   /   EN', R, 38, 8, 'Strong', SOFT, right=True)
            self.line(55)
            self.line(791)
            self.text(f'English edition   /   {RELEASE["version"]}     +     Storefront API v2', X, 811, 8, 'Book', SOFT)
            self.text(f'{number:02}    /    {total:02}', R, 811, 9, 'Strong', INK, right=True)
            self.y = 83

    def begin(self, role, label=None):
        require(not self.inside, 'Nested PDF content')
        self.inside = True
        if role == 'Artifact':
            self.c.addLiteral('/Artifact BMC')
        else:
            self.c.addLiteral(f'/{role} <</MCID {len(self.tags)}>> BDC')
            self.tags.append((role,label))

    def end(self):
        self.c.addLiteral('EMC')
        self.inside = False

    def text(self, text, x, top, size=10.5, face='Book', color=TEXT, right=False, width=None, role="P", label=None):
        length = fonts.stringWidth(text, face, size)
        if right:
            x -= length
        require(x >= 0 and x+length <= W and length <= (width or WIDTH)+0.1,
                f'Line overflow on page {self.number}: {text}')
        standalone = not self.inside
        if standalone:
            self.begin('Artifact' if self.number>1 and (top<52 or top>795) else role,label)
        self.c.setFont(face, size)
        self.c.setFillColor(HexColor(color))
        self.c.drawString(x, H-top, text)
        if standalone:
            self.end()

    def line(self, y):
        self.begin("Artifact")
        self.c.setStrokeColor(HexColor('#dce1ef'))
        self.c.line(X, H-y, R, H-y)
        self.end()

    def box(self, x, y, w, h, fill, radius=8):
        self.begin("Artifact")
        self.c.setFillColor(HexColor(fill))
        self.c.roundRect(x, H-y-h, w, h, radius, stroke=0, fill=1)
        self.end()

    def paragraph(self, text, size=10.8, leading=16.4, face='Book', color=TEXT, inset=0, pad=0):
        self.begin({37:'H1',22:'H2',12:'H3'}.get(size,'P'))
        width = WIDTH-inset-pad
        for row in wrap(text, face, size, width):
            self.text(row, X+inset, self.y, size, face, color, width=width)
            self.y += leading
        self.end()

    def link(self, label, path):
        require(path.startswith('/') and not path.startswith('//'), path)
        self.text(label + '   >', X, self.y, 10.2, 'Strong', INDIGO, role='Link', label=label)
        self.c.linkURL(RELEASE['origin']+path, (X,H-self.y-3,R,H-self.y+13))
        self.y += 22

    def cover(self, summary, info, slug):
        self.box(0, 0, W, H, '#111C40', 0)
        self.box(X, 47, 33, 33, '#5147D4', 8)
        for dx, width in ((7,1.5),(11,2),(15,1),(19,3),(25,1)):
            self.box(X+dx, 55, width, 17, WHITE, 0)
        self.text('ezPos', X+43, 73, 27, 'Strong', WHITE)
        self.text('DEVELOPER LIBRARY     /     EN', R, 70, 9, 'Strong', MINT, right=True)
        # Vector ribbon with six ports, one highlighted for this volume.
        for i in range(6):
            x, y = X+i*84, 257-i*15
            self.box(x, y, 76, 51, '#5147d4' if i%2 else '#6960ed', 12)
            self.box(x, y+17, 76, 36, '#2c3285', 10)
            self.box(x, y-22, 76, 54, MINT if i == list(GUIDES).index(slug) else '#8984ff', 12)
            self.box(x+17, y+2, 42, 5, '#182652', 2)
        self.text('FIELD GUIDE    /    %02d' % (list(GUIDES).index(slug)+1), X, 394, 10, 'Strong', MINT)
        self.y = 450
        self.paragraph(self.title, 37, 45, 'Strong', WHITE)
        self.y += 1
        self.paragraph(summary, 14, 22, 'Book', '#D7E1FF', pad=47)
        self.text('STOREFRONT   /   V2       +       WEBHOOKS   /   V1', X, 715, 9, 'Strong', MINT)
        self.text(info, X, 745, 10, 'Book', WHITE)
        self.text('Open the developer portal   >', X, 777, 10, 'Strong', WHITE, role='Link', label='Open the developer portal')
        self.c.linkURL(RELEASE['origin']+'/developers', (X,H-783,R,H-764))

    def contents(self, rows, offset, topics):
        self.text('Contents', X, 108, 25, 'Strong', INK, role='H2')
        self.text('Select a title to go to the page.', X, 133, 10, 'Book', SOFT)
        for idx, topic in enumerate(topics):
            n = rows + offset + idx + 2
            y = 166 + 26*idx
            self.begin('Link', topic.title+' page '+str(n))
            self.text('%02d' % (offset+idx+1), X, y, 9, 'Strong', INDIGO)
            self.text(topic.title, X+35, y, 10, 'Book', TEXT, width=WIDTH-69)
            self.text(str(n), R, y, 10, 'Strong', INDIGO, right=True)
            self.end()
            self.c.linkRect(topic.title, f'p{n}', (X,H-y-6,R,H-y+13), relative=0, thickness=0)
            self.line(y+8)

    def body(self, topic, idx):
        self.text(f'{idx:02d}    /    {GUIDES[topic.group][0].upper()}', X, self.y, 9, 'Strong', INDIGO)
        self.y += 34
        self.paragraph(topic.title, 22, 27, 'Strong', INK)
        self.paragraph(topic.summary, 11.5, 17.5, 'Book', SOFT)
        self.y += 13
        for kind, *args in topic.blocks:
            getattr(self, kind)(*args)
        require(self.y <= 795, f'Page overflow {topic.title} at {self.y}')

    def section(self, title, text):
        self.paragraph(title, 12, 19, 'Strong', INK)
        self.paragraph(text)
        self.y += 13

    def steps(self, *items):
        for i, item in enumerate(items):
            self.box(X,self.y-13,20,20,LILAC,6)
            self.text(str(i+1),X+6,self.y+1,10,'Strong',INDIGO)
            self.paragraph(item, inset=32)
            self.y += 10
        self.y += 5

    def flow(self, *items):
        w = (WIDTH+18)/len(items)
        for i, item in enumerate(items):
            x = X + i*w
            self.box(x, self.y-10, w-18, 36, LILAC)
            self.text(item, x+10, self.y+12, 9, 'Strong', BLUE, width=w-34)
            if i+1 < len(items):
                self.text('>', x+w-13, self.y+12, 10, 'Strong', INDIGO)
        self.y += 52

    def note(self, title, text):
        height = 43 + 15*len(wrap(text,'Book',10.2,WIDTH-30))
        self.box(X,self.y-14,WIDTH,height,'#e9f7f5')
        self.text(title, X+15, self.y+6, 10.6, 'Strong', '#085950')
        self.y += 24
        self.paragraph(text,10.2,15,inset=15,pad=15)
        self.y += 21

    def code(self, text):
        lines = text.expandtabs(2).splitlines()
        self.box(X,self.y-13,WIDTH,21+12.8*len(lines),INK)
        self.begin('Code')
        for line in lines:
            self.text(line,X+13,self.y+6,9.2,'Strong' if line.startswith(('GET ','POST ')) else 'Book',
                      MINT if re.match(r'^(GET |POST |#|//|curl|const )',line) else WHITE,width=WIDTH-26)
            self.y += 12.8
        self.end()
        self.y += 30

    def figure(self, name, caption):
        image = ImageReader(str(HERE/'images'/name))
        w,h = image.getSize()
        height = min(243, WIDTH*h/w)
        self.begin("Figure",caption)
        self.c.drawImage(image,X,H-self.y-height,width=height*w/h,height=height)
        self.end()
        self.y += height+17
        self.paragraph(caption,9.4,14,color=SOFT)
        self.y += 16
