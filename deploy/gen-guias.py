# -*- coding: utf-8 -*-
# Genera las 3 guias en PDF (acumulativas): miembro, Red Rabbit y root.
import os
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib import colors
from reportlab.platypus import (SimpleDocTemplate, Paragraph, Spacer, Table,
                                TableStyle, PageBreak, HRFlowable)

ROJO = colors.HexColor("#c92a2a")
GRIS = colors.HexColor("#555555")
FONDO = colors.HexColor("#f6f2ee")

ss = getSampleStyleSheet()
st_titulo = ParagraphStyle("t", parent=ss["Title"], fontSize=26, leading=30,
                           textColor=ROJO, spaceAfter=2*mm, alignment=0)
st_sub = ParagraphStyle("s", parent=ss["Normal"], fontSize=12, leading=16,
                        textColor=GRIS, spaceAfter=6*mm)
st_h1 = ParagraphStyle("h1", parent=ss["Heading1"], fontSize=16, leading=20,
                       textColor=ROJO, spaceBefore=8*mm, spaceAfter=3*mm)
st_h2 = ParagraphStyle("h2", parent=ss["Heading2"], fontSize=12.5, leading=16,
                       textColor=colors.black, spaceBefore=5*mm, spaceAfter=2*mm)
st_p = ParagraphStyle("p", parent=ss["Normal"], fontSize=10.5, leading=15,
                      spaceAfter=2.2*mm)
st_li = ParagraphStyle("li", parent=st_p, leftIndent=6*mm, bulletIndent=1*mm)
st_num = ParagraphStyle("num", parent=st_p, leftIndent=8*mm)
st_nota = ParagraphStyle("nota", parent=st_p, textColor=GRIS, fontSize=9.5,
                         leading=13, leftIndent=4*mm, borderPadding=3,
                         backColor=FONDO, spaceBefore=1*mm, spaceAfter=3*mm)

def H1(t): return Paragraph(t, st_h1)
def H2(t): return Paragraph(t, st_h2)
def P(t):  return Paragraph(t, st_p)
def LI(t): return Paragraph(t, st_li, bulletText="\u2022")
def N(i, t): return Paragraph(f"<b>{i}.</b> {t}", st_num)
def NOTA(t): return Paragraph(t, st_nota)
def SEP(): return HRFlowable(width="100%", thickness=0.7, color=ROJO,
                             spaceBefore=2*mm, spaceAfter=4*mm)

def tabla(filas, anchos):
    t = Table(filas, colWidths=anchos)
    t.setStyle(TableStyle([
        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
        ("FONTSIZE", (0, 0), (-1, -1), 9.5),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
        ("BACKGROUND", (0, 0), (-1, 0), ROJO),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, FONDO]),
        ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#cccccc")),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 5),
        ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]))
    return t

st_celda = ParagraphStyle("celda", parent=ss["Normal"], fontSize=9.5, leading=12.5)
def C(t): return Paragraph(t, st_celda)

# ---------------------------------------------------------------- MIEMBRO
def sec_miembro(como_anexo=False):
    f = []
    f.append(H1("Guía del miembro" if not como_anexo else "Anexo: guía del miembro"))
    if como_anexo:
        f.append(NOTA("Lo que ven y hacen los usuarios normales. Conocerla te ayuda a guiarlos."))

    f.append(H2("Entrar por primera vez"))
    f.append(N(1, "Abre <b>subastas.entropy.com.mx</b> y toca <b>Entrar</b>."))
    f.append(N(2, "Escribe tu número de WhatsApp (10 dígitos) y dale <b>Continuar</b>."))
    f.append(N(3, "Toca el botón verde <b>\u201cAbrir WhatsApp y enviar\u201d</b>: se abre tu WhatsApp con un mensaje ya escrito (tu código de acceso). Solo dale <b>enviar</b>."))
    f.append(N(4, "Regresa a la app: en unos segundos dice \u201cMensaje recibido\u201d. Elige tu <b>alias</b> (así te verá el grupo en las pujas), marca la casilla de reglas y listo."))
    f.append(P("Las siguientes veces es más corto: número, botón verde, enviar y adentro — sin formularios. La sesión dura unos 3 meses, así que normalmente ni eso."))
    f.append(NOTA("¿Prefieres no usar WhatsApp para entrar? En <b>Mi cuenta › Perfil</b> ponte una <b>contraseña</b> (opcional). Desde entonces, en Entrar toca \u201cTengo contraseña\u201d. Si la olvidas, entras con el botón de WhatsApp y te pones otra."))
    f.append(P("<b>En el teléfono, instálala:</b> abre el sitio en el navegador, menú del navegador, <b>\u201cAgregar a pantalla de inicio\u201d</b>. Se comporta como app."))

    f.append(H2("Pujar"))
    f.append(N(1, "En la portada están las subastas activas. Entra a una: verás fotos, condición, precio actual, cuenta regresiva y el historial público de pujas (con alias)."))
    f.append(N(2, "Usa los <b>botones de puja rápida</b>: son los únicos montos válidos. Cada subasta sube de tanto en tanto (su incremento); si escribes un monto fuera de la escalera, la app te dice cuáles sí valen."))
    f.append(N(3, "<b>Tu puja es un compromiso de compra</b> (regla 3). No se borra."))
    f.append(N(4, "Si te superan, te llega aviso por WhatsApp y puedes contraatacar."))
    f.append(NOTA("<b>Anti-snipe:</b> una puja en los últimos 3 minutos mueve el cierre 3 minutos más (hasta 30 de tope). No esperes al último segundo: no sirve."))

    f.append(H2("Si ganas"))
    f.append(N(1, "Te llega el \u201cGanaste\u201d por WhatsApp. Todavía <b>no pagues</b>: espera."))
    f.append(N(2, "El vendedor tiene <b>7 días</b> para dejar el cartón en el <b>Red Rabbit</b>. Cuando llegue, te avisamos: <b>ahí empieza tu reloj de pago (7 días)</b>."))
    f.append(N(3, "Paga con <b>SPEI</b> (la CLABE, banco y monto exacto están en <b>Mi cuenta › Mis compras</b>, con botón de copiar) o en <b>efectivo en el Red Rabbit</b>."))
    f.append(N(4, "¿Semana complicada? En Mi cuenta hay un botón de <b>\u201cnecesito más tiempo\u201d</b>: úsalo <b>antes</b> de que venza y tienes +7 días (máximo 14). Sin pago ni aviso: suspensión de 1 mes y 1 strike (3 = ban)."))
    f.append(N(5, "Confirmado tu pago, recibes tu <b>código de recolección</b> por WhatsApp (también en Mi cuenta, con QR). <b>Sin código no hay entrega.</b>"))
    f.append(N(6, "Ve al Red Rabbit, muestra el código, <b>inspecciona tu cartón</b> y llévatelo. Si la condición no coincide con las fotos, se levanta disputa ahí mismo: reembolso completo si procede."))
    f.append(N(7, "Tienes <b>30 días</b> para recogerlo; después pasa a resguardo."))
    f.append(NOTA("¿Te arrepentiste? Puedes cancelar <b>dentro de las 24 horas</b> del cierre sin strike (el lote se ofrece al segundo lugar). Después, cancelar cuenta como impago."))

    f.append(H2("Si vendes"))
    f.append(N(1, "<b>Vender</b> › llena el formulario: título, 2 a 8 fotos (frente y reverso, con luz), fecha de término (tip: 8-11 pm cierra mejor), monto de inicio, incremento y condición."))
    f.append(N(2, "La moderación la revisa: la <b>aprueba</b> (se publica con número, p. ej. #007) o te la <b>regresa</b> con un comentario para corregir y reenviar."))
    f.append(N(3, "Publicada, síguela en vivo. Si alguien puja, ya no se puede retirar."))
    f.append(N(4, "¿Se vendió? Lleva el cartón al <b>Red Rabbit en 7 días</b>. Cuando el comprador pague y recoja, se libera tu pago: <b>el 92% del remate</b>, por SPEI a tu CLABE (ponla en <b>Mi cuenta › Perfil</b>) o en efectivo en tienda."))
    f.append(N(5, "¿Cerró sin pujas? <b>Re-lístala</b> desde Mi cuenta cuando quieras."))
    f.append(N(6, "¿El ganador no pagó? Te avisamos y en Mi cuenta eliges cómo salir, de acuerdo con la moderación (regla 12): <b>pedir la garantía</b> (existe si alguien se anima voluntariamente a quedarse el cartón) o <b>cancelar y re-subastar</b> sin strike para ti."))

    f.append(H2("Ayuda"))
    f.append(P("Escríbele al <b>WhatsApp de soporte</b> (el número está al pie de la pantalla de Entrar y en Reglas). Ahí también se piden cambios de número, dudas de pagos y temas de datos personales."))
    return f

# ------------------------------------------------------------- RED RABBIT
def sec_rr(como_anexo=False):
    f = []
    f.append(H1("Guía del moderador Red Rabbit" if not como_anexo else "Anexo: guía del moderador Red Rabbit"))
    f.append(P("Entras igual que cualquier miembro; con tu rol aparece <b>Panel</b> en el menú. "
               "Tu panel tiene 5 pestañas: toda la operación del día a día."))
    f.append(NOTA("Lo que NO puedes hacer (roles, teléfonos, Config, pausa, borrar subastas, reset, "
                  "anonimizar) es de Link: pídeselo."))

    f.append(H2("[Cola] Aprobar subastas"))
    f.append(LI("Revisa fotos y datos. Si algo falta: <b>Regresar</b> con nota (el vendedor la ve, corrige y reenvía)."))
    f.append(LI("Antes de aprobar, fija el <b>valor de referencia</b>: toca <b>Precio</b> y la app busca el precio de mercado de la carta (MTG) y lo convierte a pesos. Es sugerencia: ajústalo por condición. Si no la encuentra (Pokémon u otros), escríbelo a mano."))
    f.append(LI("<b>Aprobar y publicar</b> genera el anuncio listo para pegar en el Canal de WhatsApp."))
    f.append(LI("Ojo con el sello <b>\u201cRequiere depósito previo\u201d</b> (vendedores con 2+ strikes): no la apruebes hasta marcar <b>Cartón depositado</b>."))
    f.append(LI("Una activa con problema serio: <b>Cancelar</b> con motivo (avisa a vendedor y a todos los postores)."))

    f.append(H2("[Órdenes] El ciclo de cada venta"))
    f.append(N(1, "Llega el cartón del vendedor: <b>Cartón recibido en Red Rabbit</b> (arranca el reloj de pago del comprador; le avisa solo)."))
    f.append(N(2, "Llega el pago: <b>Pago SPEI confirmado</b> (captura el monto si difiere) o <b>Cobrado en efectivo</b>. Esto genera el código de recolección."))
    f.append(N(3, "¿El comprador pide tiempo? El botón de <b>Prórroga</b> se marca en amarillo si la solicitó: un toque y tiene +7 días."))
    f.append(N(4, "¿Botón equivocado? <b>Deshacer</b> (cartón, pago o entrega) revierte con rastro."))
    f.append(N(5, "<b>Buscar</b> (abajo) encuentra cualquier orden pasada por número, título o alias."))

    f.append(H2("[Entrega] Cuando vienen a recoger"))
    f.append(N(1, "Pide el <b>código de recolección</b> (o escanéalo con la cámara)."))
    f.append(N(2, "La pantalla dice qué cartón(es) entregar y a quién."))
    f.append(N(3, "<b>El comprador inspecciona ahí mismo.</b> ¿Todo bien? <b>Entregado</b> (libera el pago al vendedor). ¿Reclama la condición? <b>Disputa</b> con nota; la resuelve moderación."))

    f.append(H2("[Pagos] Transferencias a vendedores"))
    f.append(LI("Lista de <b>payouts pendientes</b> con la CLABE copiable de cada quien."))
    f.append(LI("Al transferir: <b>Marcar pagado</b> con vía (SPEI/efectivo) y referencia."))
    f.append(LI("Los tiles de arriba son el estado de la caja. Los <b>CSV</b> exportan todo; la <b>liquidación mensual</b> saca el corte tienda-moderador del mes."))

    f.append(H2("[WhatsApp] Avisos y soporte"))
    f.append(LI("<b>Por enviar:</b> en modo automático aquí solo caen los avisos que fallaron o los marcados \u201clos mando yo\u201d (p. ej. el del código de recolección). Cada uno trae botón para mandarlo y marcarlo."))
    f.append(LI("<b>Bandeja de soporte:</b> lo que la gente escribe al número oficial. Escribe tu respuesta en el campo y <b>Responder</b>: sale <b>desde el número oficial</b>. Si su ventana de 24 h cerró, la app te avisa y usas \u201cDesde mi WhatsApp\u201d."))
    f.append(LI("Termina siempre con <b>Atendido</b> para dejar el contador en cero."))

    f.append(H2("Ritmo sugerido del día"))
    f.append(P("Abrir Panel › <b>WhatsApp</b> (¿algo por mandar o responder?) › <b>Cola</b> (¿subastas por aprobar?) › "
               "<b>Órdenes</b> (¿cartones o pagos que registrar?) › y <b>Entrega</b>/<b>Pagos</b> cuando alguien viene o cuando transfieren."))
    return f

# ------------------------------------------------------------------- ROOT
def sec_root():
    f = []
    f.append(H1("Guía de root (Link)"))
    f.append(P("Todo lo del Red Rabbit, más la pestaña <b>Config</b> (solo tú la ves) y las decisiones de dueño."))

    f.append(H2("[Config] Los controles de la app"))
    f.append(LI("<b>Pagos y tienda:</b> CLABE/cuenta/banco/titular donde paga la gente, y el horario del Red Rabbit (sale en reglas y mensajes)."))
    f.append(LI("<b>WhatsApp y app:</b> URL pública, número de soporte, link del Canal, modo de envío (manual/Cloud API), Phone Number ID, token, verify token, App Secret, tope de OTPs (~100 en lanzamiento), <b>tipo de cambio USD-MXN</b> (se actualiza solo una vez al día; si lo corriges a mano, tu valor vale hasta el siguiente refresco) y plantillas aprobadas (JSON del script -Listar)."))
    f.append(LI("<b>Avisos que quiero mandar yo:</b> lo marcado nunca sale solo; queda en la bandeja con su botón. Viene marcado el del código de recolección."))
    f.append(LI("<b>Cómo se entrega el código de acceso:</b> déjalo en \u201cel usuario nos manda el código\u201d (la otra opción exige verificar el negocio ante Meta)."))
    f.append(LI("<b>Modo desarrollo:</b> OFF en producción, siempre."))

    f.append(H2("Usuarios (dentro de Config)"))
    f.append(LI("<b>Hacer moderador Red Rabbit</b> / <b>Quitar moderador</b>: solo tú puedes."))
    f.append(LI("<b>Ban</b> (pujas fantasma, regla 11; te avisa si deja posiciones vivas), suspensiones y <b>corrección de strikes</b> mal puestos."))
    f.append(LI("<b>Anonimizar (ARCO)</b> cuando alguien pide borrar sus datos: limpia alias/teléfono/CLABE y mata sus accesos; conserva solo la contabilidad."))
    f.append(LI("Cambios de <b>teléfono</b> (la gente pierde SIMs): tú, nadie más."))

    f.append(H2("Decisiones de dueño"))
    f.append(LI("<b>Pausa</b> (vacaciones): congela todos los plazos y avisa a las órdenes activas; al reanudar, los plazos se recorren solos."))
    f.append(LI("<b>Impago con garantía:</b> el vendedor \u201cpide la garantía\u201d; tú buscas quién se anima a cubrirla (la tienda, tú <b>si quieres</b>, o un miembro) y la registras con su pagador. Si nadie se anima, anúlala y cancela para re-subasta. <b>Nunca estás obligado a quedarte una carta.</b>"))
    f.append(LI("<b>Eliminar subasta</b> (al pie de su página) y <b>Empezar limpio</b> (Config, escribe BORRAR TODO): herramientas de limpieza; la segunda deja la numeración en #001."))
    f.append(LI("<b>Historial</b> en cada orden y los CSV de la caja negra: todo lo que ha pasado, con actor y fecha, para resolver cualquier controversia."))

    f.append(H2("Infraestructura"))
    f.append(P("Servidor, dominio, backups, Meta y recuperación de desastres viven en <b>RUNBOOK.md</b> (accesos) y "
               "<b>DEPLOY.md</b> (procedimientos). Actualizar la app desde la carpeta del proyecto:"))
    f.append(NOTA("scp -r pb_hooks pb_migrations pb_public root@TU_IP:/opt/subastas/<br/>"
                  "ssh root@TU_IP \"systemctl restart subastas\""))
    return f

def portada(titulo, para, incluye):
    f = []
    f.append(Spacer(1, 8*mm))
    f.append(Paragraph("Subastas de Cartón", st_titulo))
    f.append(Paragraph(titulo, ParagraphStyle("pt", parent=st_titulo, fontSize=17,
                                              textColor=colors.black, leading=22)))
    f.append(Spacer(1, 2*mm))
    f.append(Paragraph(para, st_sub))
    filas = [[C("<b>Este documento incluye</b>")]] + [[C(x)] for x in incluye]
    f.append(tabla(filas, [150*mm]))
    f.append(Spacer(1, 3*mm))
    f.append(Paragraph("subastas.entropy.com.mx · julio 2026", st_sub))
    f.append(SEP())
    return f

def pie(canv, doc):
    canv.saveState()
    canv.setFont("Helvetica", 8)
    canv.setFillColor(GRIS)
    canv.drawString(20*mm, 12*mm, "Subastas de Cartón — subastas.entropy.com.mx")
    canv.drawRightString(196*mm, 12*mm, f"pág. {canv.getPageNumber()}")
    canv.restoreState()

def construir(nombre, flujo):
    doc = SimpleDocTemplate(nombre, pagesize=letter,
                            leftMargin=20*mm, rightMargin=20*mm,
                            topMargin=18*mm, bottomMargin=20*mm,
                            title=os.path.splitext(os.path.basename(nombre))[0],
                            author="Subastas de Cartón")
    doc.build(flujo, onFirstPage=pie, onLaterPages=pie)
    print(nombre, "OK", os.path.getsize(nombre), "bytes")

salida = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "guias")
os.makedirs(salida, exist_ok=True)

# 1) Miembro
construir(os.path.join(salida, "Guia-Miembro.pdf"),
    portada("Guía del miembro",
            "Cómo entrar, pujar, ganar, pagar, recoger y vender.",
            ["Guía del miembro"]) + sec_miembro())

# 2) Red Rabbit = su guía + anexo miembro
construir(os.path.join(salida, "Guia-Red-Rabbit.pdf"),
    portada("Guía del moderador Red Rabbit",
            "La operación diaria: cola, órdenes, entregas, pagos y bandeja.",
            ["Guía del moderador Red Rabbit", "Anexo: guía del miembro"])
    + sec_rr() + [PageBreak()] + sec_miembro(como_anexo=True))

# 3) Root = todo
construir(os.path.join(salida, "Guia-Root.pdf"),
    portada("Guía de root (Link)",
            "Config, usuarios, decisiones de dueño e infraestructura.",
            ["Guía de root (Link)", "Anexo: guía del moderador Red Rabbit", "Anexo: guía del miembro"])
    + sec_root() + [PageBreak()] + sec_rr(como_anexo=True)
    + [PageBreak()] + sec_miembro(como_anexo=True))
