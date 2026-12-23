# Planning poker

Node 18 ou superior, sem dependências.

## Rodar local

    node server.js

Abra http://localhost:3000

## Publicar no Render (grátis)

1. Crie um repositório no GitHub com estes arquivos na raiz.
2. No Render: New > Web Service > conecte o repositório.
3. Build Command: `true`. Start Command: `node server.js`. Plano: Free.
4. Abra o endereço gerado, crie a sala e use "Copiar link".

## Como funciona

- Quem cria a sala é o adm, reconhecido pelo navegador em que a criou.
- O servidor só envia o valor dos votos depois da revelação, inclusive para o adm.
- As salas ficam em memória. Se o servidor reiniciar, a sala é recriada, mas votos e histórico se perdem.
- Rode uma única instância.
