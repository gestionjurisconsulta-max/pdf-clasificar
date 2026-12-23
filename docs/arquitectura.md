# Arquitectura

```
  navegador                                VPS
 ┌──────────────────────────────┐        ┌───────────────────────────┐
 │ la aplicación (React)         │ ◀───── │ frontend (nginx)           │
 │  · pdf.js       lee el PDF    │        │  · sirve el build de Vite  │
 │  · Tesseract    OCR           │        │  HTTP_PORT (8080)          │
 │  · pdf-lib      trocea        │        └───────────────────────────┘
 │  · JSZip        arma el ZIP   │
 └──────────────────────────────┘
```

Todo el trabajo ocurre en el navegador. El VPS sólo entrega la web: no hay API,
ni base de datos, ni volúmenes. **Los PDF y la lista de empresas no salen del
equipo de quien la usa**, salvo que active a propósito el motor AI GEMINI.

Hasta diciembre de 2026 había además un modo Servidor, con un backend en Python
y Postgres, que hacía el mismo trabajo en el VPS. Se quitó para no mantener la
clasificación en dos lenguajes. Está en el historial de git, en el commit
`c6c3abc` y anteriores.

Esto tiene dos consecuencias que conviene saber:

- **El trabajo depende de la pestaña.** Si se cierra o se recarga a mitad, hay
  que volver a empezar. El ritmo en los PDF escaneados es el del equipo de cada
  uno.
- **No hace falta copia de seguridad de nada**: no se guarda nada.

## El recorrido de un PDF

1. `App.tsx` abre cada PDF con pdf.js (para verlo y leerlo) y con pdf-lib (para
   trocearlo), y genera una miniatura por hoja.
2. Al dividir, `pdfService` saca el texto de cada hoja. `textLayoutService`
   recompone las **líneas** según la posición de cada trozo: pdf.js los entrega
   en el orden en que se escribieron y sin saltos, y casi todas las reglas de
   más abajo miran la línea. Si la hoja no trae texto, es un escaneo y va a OCR.
3. `continuationService` decide qué hojas forman un mismo documento, PDF a PDF.
   Lo que el usuario haya unido a mano no pasa por aquí.
4. `classifyService` mira **todas las hojas** de cada documento y saca la
   empresa (`matchingService`), el número (`invoiceNumberService` y
   `headerDocService`) y el tipo (`documentTypeService`).
5. `mergeService` escribe un PDF por documento, en
   `Facturas/<empresa>/` o `Albaranes/<empresa>/`.

Cuando el texto encaja con varias empresas **no se elige la primera**: el
documento queda en *Pendiente de asignar*. Una factura en la carpeta equivocada
cuesta más que una pendiente.

## Cómo distinguir una factura de un albarán

El criterio principal es la **cabecera**, no el recuento de palabras en toda la
página. Una factura menciona muy a menudo el albarán del que procede ("según
nuestro albarán A-3312"), así que contar apariciones falla justo en el caso más
común.

El orden de decisión es:

1. Si una línea de la cabecera se titula a sí misma (*"ALBARÁN: A6-004757"*),
   manda ese título, aunque la página liquide impuestos.
2. Si la cabecera menciona un albarán **y** la página liquida impuestos (dos o
   más señales de base imponible, IVA, cuota, IRPF, total factura) → **factura**.
   Un albarán lista mercancía; no calcula IVA.
3. Si la cabecera menciona un albarán → **albarán**. Si aparecen los dos
   títulos, manda el que va antes.
4. Si la cabecera menciona una factura → **factura**.
5. Sin título reconocible, decide el recuento de señales fiscales frente a las
   de entrega (bultos, transportista, recibí conforme).
6. Si no hay nada → **desconocido**, que se guarda con las facturas.

Un cambio de tipo entre dos hojas contiguas rompe la cadena de continuación,
aunque la segunda hoja no tenga identidad propia.

## Despliegue en el VPS

El procedimiento completo está en [despliegue.md](despliegue.md). Aquí sólo el
porqué de las decisiones que afectan a la arquitectura:

- **Nada escucha fuera de la máquina.** El contenedor publica en
  `${HTTP_BIND:-127.0.0.1}`. Quien habla con internet es el nginx del host, que
  además pone el TLS.
- **No hay inicio de sesión.** Nadie puede ver los documentos de otro, porque no
  pasan por el servidor, pero cualquiera que conozca la dirección puede abrir la
  aplicación. Si no debe ser así, el vhost admite `auth_basic`.
- **El motor AI GEMINI no funciona en el VPS.** Su endpoint vive en el servidor
  de desarrollo de Vite, que es quien guarda la clave de la API.
