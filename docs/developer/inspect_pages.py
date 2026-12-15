"""Render every page offline. Supply --proofs to save review sheets outside public/."""
import argparse
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw
import pypdfium2 as pdfium
from model import ROOT, read, require


def inspect(folder, proofs):
    manifest=read(folder/'manifest.json')
    count=0
    for guide in manifest['guides']:
        pdf=pdfium.PdfDocument(folder/guide['file'])
        require(len(pdf)==guide['pages'],guide['file'])
        for i in range(len(pdf)):
            page=pdf[i]
            bitmap=page.render(scale=1.45)
            image=bitmap.to_pil().convert('RGB')
            if proofs:
                if i%20==0:
                    sheet=Image.new('RGB',(1000,1140),'#dedfe6')
                mini=image.copy()
                mini.thumbnail((191,268))
                x,y=(i%5)*200+4,((i%20)//5)*285
                sheet.paste(mini,(x,y))
                ImageDraw.Draw(sheet).text((x,y+268),str(i+1),fill='#111c40')
                if i%20==19 or i==len(pdf)-1:
                    sheet.save(proofs/(guide['slug']+'-'+str(i//20+1)+'.png'))
            if i>0:
                ink=ImageChops.difference(image, Image.new('RGB',image.size,'white')).convert('L')
                box=ink.getbbox()
                require(box and box[0]>45 and box[2]<image.width-45 and box[1]>18 and
                        box[3]<image.height-20, f"Unexpected margin on {guide['file']} {i+1}")
                require(ink.crop((45,95,image.width-45,1080)).getbbox(),
                        f"Empty page {guide['file']} {i+1}")
            count+=1
            bitmap.close()
            page.close()
        pdf.close()
    print('Rendered and inspected',count,'pages in',len(manifest['guides']),'PDFs')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--proofs',action='store_true')
    parser.add_argument('--folder',type=Path,default=ROOT/'output/pdf')
    args=parser.parse_args()
    proofs=ROOT/'tmp/pdfs' if args.proofs else None
    if proofs:
        proofs.mkdir(parents=True,exist_ok=True)
    inspect(args.folder,proofs)
