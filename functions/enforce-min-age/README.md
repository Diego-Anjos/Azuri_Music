# enforce-min-age

Appwrite Function (Node.js) que bloqueia cadastros com idade inferior a **13 anos**.

## Evento

```
databases.azuri_db.tables.6b09ab200019e24a121e.rows.*.create
```

Sempre que uma linha é criada em `profiles`, a função:

1. Lê `birth_date` do payload
2. Calcula a idade exata (ano/mês/dia) em relação a hoje
3. Se idade &lt; 13: remove a row (`tablesDB.deleteRow`) e o usuário (`users.delete`)

## Coluna no Console

Em **Databases → Azuri Music DB → profiles → Columns**, confirme que `birth_date` está **Required**.  
Não use Max estático na coluna Datetime — o limite é rolante (hoje − 13 anos) e fica nesta Function + no client (`validateMinimumAge`).

## Deploy (Console)

1. Functions → Create Function → Node.js 18+
2. Cole o código de `src/main.js` (ou faça deploy desta pasta via CLI)
3. Events → adicione o evento acima
4. Variables:
   - `APPWRITE_API_KEY` — API key com escopo Databases + Users
   - `APPWRITE_DATABASE_ID` = `azuri_db` (opcional)
   - `APPWRITE_PROFILES_TABLE_ID` = `6b09ab200019e24a121e` (opcional)

## Alinhamento com o client

A constante `MIN_USER_AGE = 13` deve permanecer igual a `src/lib/appwrite.ts`.
